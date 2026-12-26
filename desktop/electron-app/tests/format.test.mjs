import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

async function loadTsModule(relativePath) {
  const entry = path.resolve(APP_ROOT, relativePath);
  const result = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
  });
  const js = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`;
  return import(dataUrl);
}

const formatMod = await loadTsModule("src/lib/format.ts");
const highlightMod = await loadTsModule("src/lib/highlight.ts");
const zhMod = await loadTsModule("src/i18n/zh-CN.ts");
const enMod = await loadTsModule("src/i18n/en-US.ts");
const v1Adapters = await loadTsModule("src/lib/v1Adapters.ts");
const v1Delegation = await loadTsModule("src/lib/v1Delegation.ts");
const prismSettingsMod = await loadTsModule("src/lib/prismSettings.ts");
const { editModelCredential, modelOriginChanged, requiresHttpConsent } = await loadTsModule("src/lib/modelCredentialDraft.ts");

it("only remote HTTP model services need explicit consent", () => {
  for (const url of ["https://model.invalid", "http://localhost:8080", "http://127.1", "http://127.23.4.5", "http://[::1]", "http://"]) {
    assert.equal(requiresHttpConsent(url), false, url);
  }
  for (const url of ["http://model.invalid/v1", "HTTP://192.168.0.1", "http://localhost.example", "http://127.0.0.1.example", "http://[2001:db8::1]"]) {
    assert.equal(requiresHttpConsent(url), true, url);
  }
});

it("asks about credential reuse only when the model endpoint changes origin", () => {
  const url = "https://provider.example/v1";
  assert.equal(modelOriginChanged(url, "https://PROVIDER.example:443/other"), false);
  assert.equal(modelOriginChanged(url, "https://"), false);
  assert.equal(modelOriginChanged(url, "https://provider.example:444/v1"), true);
  assert.equal(modelOriginChanged(url, "https://another.example/v1"), true);
  assert.equal(modelOriginChanged(url, "http://provider.example/v1"), true);
});

it("replaces a preset credential source with the one entered in a model or service form", () => {
  const preset = { api_key: "", api_key_env: "PROVIDER_KEY", clear_secret: false };
  assert.deepEqual(editModelCredential(preset, "api_key", " "), { ...preset, api_key: " " });
  const key = editModelCredential(preset, "api_key", "fixture");
  assert.deepEqual(key, { api_key: "fixture", api_key_env: "", clear_secret: false });
  assert.deepEqual(editModelCredential(key, "api_key_env", "PROVIDER_KEY"), preset);

  const cleared = { api_key: "", api_key_env: "", clear_secret: true };
  assert.deepEqual(editModelCredential(cleared, "api_key", "fixture"), key);
});

it("prefers the live chat owner and leaves an awaiting supervisor out of steer routing", () => {
  const waiting = { id: "waiting", seq: 4, state: "waiting_workers", awaiting_reports: true };
  const wakeQueued = { ...waiting, state: "queued" };
  const finished = { id: "finished", seq: 6, state: "succeeded" };
  const queued = { id: "queued", seq: 7, state: "queued", started_at: null };
  const live = { id: "live", seq: 2, state: "running", started_at: 1 };
  assert.equal(v1Adapters.selectV1ChatRun([finished, waiting]), waiting);
  assert.equal(v1Adapters.canSteerV1Run(waiting), false);
  assert.equal(v1Adapters.canSteerV1Run(wakeQueued), false);
  assert.equal(v1Adapters.selectV1ChatRun([wakeQueued, queued]), queued);
  assert.equal(v1Adapters.selectV1ChatRun([queued, live, waiting]), live);
  assert.equal(v1Adapters.canSteerV1Run(live), true);
});

it("shows only one schedule card for retries of the same activated plan", () => {
  const output = {
    status: "created", responsibility_id: "work", chat_id: "work-chat",
    draft: { request_id: "chat-plan-" + "0".repeat(64), plan: { title: "Check fixture" } },
  };
  const messages = [1, 2].map(seq => ({
    seq, created_at: seq,
    item: { type: "tool", name: "propose_responsibility", call_id: "call-" + seq, output },
  }));
  const chat = v1Adapters.buildV1ConversationMessages({
    chatId: "top", messages, inputs: [], filesById: new Map(), supervisor: true,
  });
  assert.equal(chat.length, 1);
  assert.equal(chat[0].text, "Check fixture");
});

it("reads paged task reports with stable ids, multiline titles and a verified routing footer", () => {
  const row = { seq: 72, created_at: 20, pending: true,
    detail: "下属回报 · 第一行\n第二行 · 需要处理\n请检查\n任务 old · 对话 x · 执行 r0\n任务 t1 · 对话 c · 执行 r · 消息 52 · 待处理审批 a" };
  assert.deepEqual(v1Delegation.mapTaskReports([row, { ...row, detail: "unrelated" }], "t1"), [{
    id: "72", taskId: "t1", kind: "blocked", text: "请检查\n任务 old · 对话 x · 执行 r0",
    approvalId: "a", childChatId: "c", childMessageSeq: 52, pending: true, createdAt: 20,
  }]);
  assert.deepEqual(v1Delegation.mapTaskReports([row], "old"), []);
});

it("groups manager and worker tasks by assignment, retaining independent direct workers", () => {
  const manager = { id: "manager", title: "Manager", created_at: 1, depends_on: [], target_chat_id: "manager-chat" };
  const worker = { id: "worker", title: "Worker", created_at: 2, depends_on: ["direct"],
    parent_task_id: "manager", target_chat_id: "worker-chat", active_run_id: "worker-run" };
  const direct = { id: "direct", title: "Direct", created_at: 3, depends_on: [] };
  const agent = { run_id: "worker-run", thread_id: "worker-chat" };
  const tree = v1Delegation.buildDelegationTree([worker, manager, direct], [agent], "top");
  assert.deepEqual(tree.map(({ task, children }) => [task.id, children.map(({ task }) => task.id)]),
    [["direct", []], ["manager", ["worker"]]]);
  assert.equal(tree[1].children[0].subagent, agent);
  assert.deepEqual(tree[1].children[0].dependencyTitles, ["Direct"]);
});

it("keeps internal delegation reports, system context updates, and empty tool calls out of the supervisor transcript while showing every non-empty assistant reply consistently with QQ", () => {
  const notice = { type: "notice", text: "下属回报 · 核验文件 · 已回报\n已验证。\n任务 t1 · 对话 child · 执行 r1 · 消息 23" };
  const sysNotice = { type: "notice", text: "<system_context_update>\n[active_plan]\n1. [completed] check\n</system_context_update>" };
  const messages = [
    { seq: 1, item: { type: "user", text: "Internal assignment", files: [] }, created_at: 1 },
    { seq: 2, item: notice, created_at: 2 },
    { seq: 3, item: { type: "assistant", text: "", calls: [{ name: "delegate_task" }] }, created_at: 3 },
    { seq: 4, item: { type: "assistant", text: "Running...", calls: [{ name: "delegate_task" }] }, created_at: 4 },
    { seq: 5, item: sysNotice, created_at: 5 },
    { seq: 6, item: { type: "assistant", text: "已验收。", calls: [] }, created_at: 6 },
  ];
  const inputs = [
    { seq: 1, run_id: "parent", request_id: "task:t1", state: "applied", message_seq: 1,
      user_authored: false, item: messages[0].item, created_at: 1 },
    { seq: 2, run_id: "parent", request_id: "delegation-report:10:abc", state: "applied",
      message_seq: 2, user_authored: false, item: notice, created_at: 2 },
  ];
  const reports = v1Delegation.collectDelegationReports(messages, inputs, "t1");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].childMessageSeq, 23);
  assert.equal(reports[0].text, "已验证。");
  const chat = v1Adapters.buildV1ConversationMessages({
    chatId: "parent", messages, inputs, filesById: new Map(), supervisor: true,
  });
  assert.deepEqual(
    chat.map(({ text, phase }) => ({ text, phase })),
    [
      { text: "Running...", phase: "final_answer" },
      { text: "已验收。", phase: "final_answer" },
    ]
  );
  const blocks = formatMod.groupConversationMessages(chat);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "message");
  assert.equal(blocks[0].message.text, "Running...");
  assert.equal(blocks[1].kind, "message");
  assert.equal(blocks[1].message.text, "已验收。");
});

it("keeps every non-empty assistant reply visible in supervisor and Quick chats while grouping tool calls cleanly in Quick Chat", () => {
  const messages = [
    { seq: 1, item: { type: "user", text: "帮我查一下项目构建", files: [] }, created_at: 1000 },
    {
      seq: 2,
      item: {
        type: "assistant",
        text: "收到，我先定位项目并安排构建检查。",
        calls: [{ id: "c1", name: "search_projects", arguments: "{}" }],
      },
      created_at: 2000,
    },
    { seq: 3, item: { type: "tool", call_id: "c1", name: "search_projects", output: { ok: true } }, created_at: 2500 },
    {
      seq: 4,
      item: {
        type: "assistant",
        text: "",
        calls: [{ id: "c1b", name: "read_file", arguments: "{}" }],
      },
      created_at: 2700,
    },
    {
      seq: 5,
      item: {
        type: "assistant",
        text: "Calling delegate_task...",
        calls: [{ id: "c2", name: "delegate_task", arguments: "{}" }],
      },
      created_at: 3000,
    },
    { seq: 6, item: { type: "assistant", text: "已派发给项目负责人执行，完成后第一时间同步你。", calls: [] }, created_at: 4000 },
  ];
  const inputs = [
    {
      seq: 1, run_id: "r1", request_id: "req-1", state: "applied", message_seq: 1,
      user_authored: true, item: messages[0].item, created_at: 1000,
    },
  ];
  const supervisorChat = v1Adapters.buildV1ConversationMessages({
    chatId: "top", messages, inputs, filesById: new Map(), supervisor: true,
  });
  assert.deepEqual(
    supervisorChat.map(({ role, text, phase }) => ({ role, text, phase })),
    [
      { role: "user", text: "帮我查一下项目构建", phase: null },
      { role: "assistant", text: "收到，我先定位项目并安排构建检查。", phase: "final_answer" },
      { role: "assistant", text: "Calling delegate_task...", phase: "final_answer" },
      { role: "assistant", text: "已派发给项目负责人执行，完成后第一时间同步你。", phase: "final_answer" },
    ]
  );

  // In Quick Chat / Codex hands-on chats (non-supervisor), every non-empty assistant commentary
  // prose reply stays a top-level message outside collapsed tool-call process blocks, just like Codex.
  const quickChat = v1Adapters.buildV1ConversationMessages({
    chatId: "q1", messages, inputs, filesById: new Map(), supervisor: false,
  });
  const blocks = formatMod.groupConversationMessages(quickChat);
  assert.equal(blocks.length, 6);
  assert.equal(blocks[0].kind, "message");
  assert.equal(blocks[0].message.role, "user");
  assert.equal(blocks[1].kind, "message");
  assert.equal(blocks[1].message.text, "收到，我先定位项目并安排构建检查。");
  assert.equal(blocks[2].kind, "process");
  assert.deepEqual(
    blocks[2].messages.map((m) => m.text),
    ["search_projects()", "search_projects · ok", "read_file()"]
  );
  assert.equal(blocks[3].kind, "message");
  assert.equal(blocks[3].message.text, "Calling delegate_task...");
  assert.equal(blocks[4].kind, "process");
  assert.deepEqual(
    blocks[4].messages.map((m) => m.text),
    ["delegate_task()"]
  );
  assert.equal(blocks[5].kind, "message");
  assert.equal(blocks[5].message.text, "已派发给项目负责人执行，完成后第一时间同步你。");
});

it("does not emit orphan user input receipts older than the loaded messages window", () => {
  const messages = [
    { seq: 500, item: { type: "user", text: "最新问题", files: [] }, created_at: 500000 },
    { seq: 501, item: { type: "assistant", text: "最新回复", calls: [] }, created_at: 501000 },
  ];
  const inputs = [
    // Older materialized inputs outside the loaded [500..501] window MUST NOT appear as unanswered user bubbles
    { seq: 1, run_id: "r1", request_id: "old-1", state: "applied", message_seq: 100, user_authored: true, item: { type: "user", text: "很早以前的提问1", files: [] }, created_at: 100000 },
    { seq: 2, run_id: "r1", request_id: "old-2", state: "applied", message_seq: 200, user_authored: true, item: { type: "user", text: "很早以前的提问2", files: [] }, created_at: 200000 },
    // Already materialized inside window
    { seq: 3, run_id: "r2", request_id: "cur-1", state: "applied", message_seq: 500, user_authored: true, item: { type: "user", text: "最新问题", files: [] }, created_at: 500000 },
    // Newly applied ahead of messages refresh (seq > maxMaterializedSeq) and pending (message_seq: null) MUST still show
    { seq: 4, run_id: "r2", request_id: "new-1", state: "applied", message_seq: 505, user_authored: true, item: { type: "user", text: "刚送达的追问", files: [] }, created_at: 505000 },
    { seq: 5, run_id: "r2", request_id: "pend-1", state: "pending", message_seq: null, user_authored: true, item: { type: "user", text: "排队中的追问", files: [] }, created_at: 506000 },
  ];
  const timeline = v1Adapters.buildV1ConversationMessages({
    chatId: "top",
    messages,
    inputs,
    filesById: new Map(),
    supervisor: true,
  });
  assert.deepEqual(
    timeline.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: "最新问题" },
      { role: "assistant", text: "最新回复" },
      { role: "user", text: "刚送达的追问" },
      { role: "user", text: "排队中的追问" },
    ]
  );
});

it("formats structured TaskCheck objects and preserves human criteria in mapV1TaskToAgentTask", () => {
  assert.equal(v1Adapters.formatV1TaskCheck("cargo test"), "cargo test");
  assert.equal(
    v1Adapters.formatV1TaskCheck({
      id: "calc-reg",
      label: "计算模块回归测试通过",
      command: "py -m unittest -v test_calculation_regressions",
    }),
    "[calc-reg] 计算模块回归测试通过: py -m unittest -v test_calculation_regressions"
  );
  const mapped = v1Adapters.mapV1TaskToAgentTask(
    {
      id: "t1",
      source_chat_id: "top",
      target_chat_id: "w1",
      parent_task_id: null,
      spec: {
        request_id: "r1",
        title: "Calc fix",
        brief: "Fix calculation",
        criteria: ["计算结果准确"],
        checks: [
          { id: "calc-reg", label: "回归测试", command: "py -m unittest" },
          "cargo test --locked",
        ],
        artifacts: [],
        depends_on: [],
      },
      state: "review",
      active_run_id: "run-1",
      run_state: "succeeded",
      run_model_id: "m1",
      run_effort: "low",
      result_message_seq: 3,
      result_excerpt: "Done",
      blocked_dependencies: 0,
      created_at: 1000,
      updated_at: 2000,
    },
    new Map(),
    new Map()
  );
  assert.deepEqual(mapped.criteria, ["计算结果准确"]);
  assert.deepEqual(mapped.checks, [
    "[calc-reg] 回归测试: py -m unittest",
    "cargo test --locked",
  ]);
});

const {
  ACTIVE_AGENT_STATUSES,
  basename,
  buildTaskPlans,
  cn,
  computeReplyActivity,
  formatBytes,
  formatTimeDivider,
  groupCodexThreads,
  groupConversationMessages,
  groupSessions,
  isSvgPath,
  mergeCoordinatorState,
  mergeHistoryResults,
  messageDisplayText,
  modelEfforts,
  normalizePath,
  parseSessionOptions,
  resolveModelDisplayName,
  sessionActivityKey,
  shouldShowTimeDivider,
  statusTone,
  TIME_DIVIDER_GAP_SECONDS,
} = formatMod;

const { highlightCode } = highlightMod;
const { zhCN } = zhMod;
const { enUS } = enMod;

/* -------------------------------------------------------------------------- */
/* Test Factories                                                             */
/* -------------------------------------------------------------------------- */

function makeSession(overrides = {}) {
  return {
    id: overrides.id ?? "sess-1",
    title: overrides.title ?? "Untitled session",
    cwd: overrides.cwd ?? "F:\\subwake",
    thread_id: overrides.thread_id ?? null,
    model: overrides.model ?? null,
    effort: overrides.effort ?? null,
    paused: overrides.paused ?? 0,
    status: overrides.status ?? "idle",
    turn_id: overrides.turn_id ?? null,
    error: overrides.error ?? null,
    created: overrides.created ?? 1000,
    options: overrides.options ?? "{}",
    task_intensity: overrides.task_intensity ?? "standard",
    pinned: overrides.pinned ?? 0,
    updated: overrides.updated ?? overrides.created ?? 1000,
    scope: overrides.scope ?? "project",
    chat_kind: overrides.chat_kind,
    project_id: overrides.project_id ?? null,
    message_sequence: overrides.message_sequence ?? 0,
    last_read_sequence: overrides.last_read_sequence ?? 0,
    pending_count: overrides.pending_count ?? 0,
    running: overrides.running ?? false,
    active_agent_count: overrides.active_agent_count ?? 0,
    unread_count: overrides.unread_count ?? 0,
    prompt_summary: overrides.prompt_summary ?? null,
  };
}

function makeMessage(overrides = {}) {
  return {
    id: overrides.id ?? "msg-1",
    session_id: overrides.session_id ?? "sess-1",
    thread_id: overrides.thread_id ?? null,
    role: overrides.role ?? "assistant",
    text: overrides.text ?? "hello",
    status: overrides.status ?? "completed",
    created: overrides.created ?? 100,
    phase: overrides.phase ?? null,
    updated_revision: overrides.updated_revision ?? 1,
    notification_sequence: overrides.notification_sequence ?? 1,
    ...(overrides.attachments !== undefined ? { attachments: overrides.attachments } : {}),
  };
}

function makeCoordinatorState(overrides = {}) {
  return {
    revision: overrides.revision ?? 1,
    full: overrides.full ?? true,
    stateToken: overrides.stateToken ?? "tok-1",
    sessions: overrides.sessions ?? [],
    selected: overrides.selected ?? "sess-1",
    tasks: overrides.tasks ?? [],
    messages: overrides.messages ?? [],
    agents: overrides.agents ?? [],
    requests: overrides.requests ?? [],
    inbox: overrides.inbox ?? [],
    events: overrides.events ?? [],
    runtime: overrides.runtime ?? "running",
    activity: overrides.activity ?? {},
    models: overrides.models ?? [],
    awaitingReplySince: overrides.awaitingReplySince ?? null,
  };
}

function makeTask(overrides = {}) {
  return {
    id: overrides.id ?? "task-1",
    request_id: overrides.request_id ?? "req-1",
    title: overrides.title ?? "Task 1",
    instructions: overrides.instructions ?? "Do work",
    depends_on: overrides.depends_on ?? [],
    state: overrides.state ?? "pending",
    owner: overrides.owner ?? null,
    lease: overrides.lease ?? null,
    run_id: overrides.run_id ?? null,
    checks: overrides.checks ?? [],
    outputs: overrides.outputs ?? [],
    result: overrides.result ?? null,
    created_at: overrides.created_at ?? 100,
    updated_at: overrides.updated_at ?? 100,
    cwd: overrides.cwd ?? "F:\\subwake",
  };
}

function makeNativeThread(overrides = {}) {
  return {
    id: overrides.id ?? "thr-1",
    preview: overrides.preview ?? "Thread preview",
    cwd: overrides.cwd ?? "F:\\subwake",
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? 1000,
    status: overrides.status ?? { type: "idle" },
    ...(overrides.recencyAt !== undefined ? { recencyAt: overrides.recencyAt } : {}),
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(overrides.projectId !== undefined ? { projectId: overrides.projectId } : {}),
    ...(overrides.section !== undefined ? { section: overrides.section } : {}),
    ...(overrides.sectionEnteredAt !== undefined
      ? { sectionEnteredAt: overrides.sectionEnteredAt }
      : {}),
    ...(overrides.gitInfo !== undefined ? { gitInfo: overrides.gitInfo } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* 1. i18n Parity (zh-CN <-> en-US)                                           */
/* -------------------------------------------------------------------------- */

describe("i18n parity (zh-CN.ts <-> en-US.ts)", () => {
  function flattenDictionary(obj, prefix = "", out = new Map()) {
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        flattenDictionary(value, fullKey, out);
      } else {
        out.set(fullKey, value);
      }
    }
    return out;
  }

  function extractPlaceholders(str) {
    return [...str.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
  }

  it("has identical nested key sets in both directions", () => {
    const zhMap = flattenDictionary(zhCN);
    const enMap = flattenDictionary(enUS);

    assert.ok(zhMap.size > 100, `Expected substantial dictionary size, got ${zhMap.size}`);

    const missingInEn = [...zhMap.keys()].filter((k) => !enMap.has(k));
    const missingInZh = [...enMap.keys()].filter((k) => !zhMap.has(k));

    assert.deepEqual(missingInEn, [], `Keys present in zh-CN but missing in en-US: ${missingInEn.join(", ")}`);
    assert.deepEqual(missingInZh, [], `Keys present in en-US but missing in zh-CN: ${missingInZh.join(", ")}`);
  });

  it("contains only non-empty strings at every leaf key", () => {
    const zhMap = flattenDictionary(zhCN);
    const enMap = flattenDictionary(enUS);

    for (const [key, val] of zhMap.entries()) {
      assert.equal(typeof val, "string", `zh-CN.${key} must be a string`);
      assert.ok(val.trim().length > 0, `zh-CN.${key} must not be blank`);
    }
    for (const [key, val] of enMap.entries()) {
      assert.equal(typeof val, "string", `en-US.${key} must be a string`);
      assert.ok(val.trim().length > 0, `en-US.${key} must not be blank`);
    }
  });

  it("uses the renderer's double braces for capability counts and fallback levels in every language", () => {
    const catalogs = [flattenDictionary(zhCN), flattenDictionary(enUS)];
    for (const locale of ["de-DE", "es-ES", "fr-FR", "ja-JP", "zh-TW"]) {
      const json = readFileSync(path.join(APP_ROOT, "src/i18n", locale + ".json"), "utf8");
      catalogs.push(new Map(Object.entries(JSON.parse(json))));
    }
    for (const strings of catalogs) {
      assert.deepEqual(extractPlaceholders(strings.get("v1.capProbeAll")), ["count"]);
      assert.deepEqual(extractPlaceholders(strings.get("v1.capAlternative")), ["level"]);
      for (const [key, text] of strings) {
        assert.doesNotMatch(text, /(?<!\{)\{\w+\}(?!\})/, key);
      }
    }
  });

  it("matches every {{placeholder}} interpolation token across locales", () => {
    const zhMap = flattenDictionary(zhCN);
    const enMap = flattenDictionary(enUS);
    let placeholderKeyCount = 0;

    for (const [key, zhVal] of zhMap.entries()) {
      const enVal = enMap.get(key);
      const zhTokens = extractPlaceholders(zhVal);
      const enTokens = extractPlaceholders(enVal);

      if (zhTokens.length > 0) placeholderKeyCount += 1;

      assert.deepEqual(
        enTokens,
        zhTokens,
        `Placeholder mismatch for "${key}": zh-CN=${JSON.stringify(zhTokens)} vs en-US=${JSON.stringify(enTokens)}`
      );

      // Guard against malformed single/unbalanced braces around interpolation tokens
      const strippedZh = zhVal.replace(/\{\{\w+\}\}/g, "");
      const strippedEn = enVal.replace(/\{\{\w+\}\}/g, "");
      assert.equal(strippedZh.includes("{{"), false, `Malformed "{{" in zh-CN.${key}`);
      assert.equal(strippedZh.includes("}}"), false, `Malformed "}}" in zh-CN.${key}`);
      assert.equal(strippedEn.includes("{{"), false, `Malformed "{{" in en-US.${key}`);
      assert.equal(strippedEn.includes("}}"), false, `Malformed "}}" in en-US.${key}`);
    }

    assert.ok(placeholderKeyCount >= 10, `Expected parameterized translations, found ${placeholderKeyCount}`);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. groupSessions                                                           */
/* -------------------------------------------------------------------------- */

describe("groupSessions", () => {
  const registeredProjects = [
    { id: "p-root", cwd: "F:\\subwake", label: "Subwake Root", createdAt: 10 },
    { id: "p-electron", cwd: "F:\\subwake\\desktop\\electron-app", label: "Electron UI", createdAt: 20 },
    { id: "p-empty", cwd: "D:\\sandbox\\empty-repo", label: "Empty Repo", createdAt: 30 },
  ];
  const looseRoots = ["C:\\Users\\Dev\\Subwake-Loose", "F:\\scratch\\"];

  it("separates global session and never places it in pinned, projects, or loose", () => {
    const sessions = [
      makeSession({ id: "global-1", scope: "global", pinned: 1, cwd: "C:\\Users\\Dev\\Subwake-Loose", title: "Top Subwake" }),
      makeSession({ id: "regular-1", scope: "project", cwd: "F:\\subwake", title: "Work" }),
    ];

    const groups = groupSessions(sessions, registeredProjects, looseRoots, "");
    assert.equal(groups.global?.id, "global-1");
    assert.equal(groups.pinned.length, 0);
    assert.equal(groups.loose.length, 0);
    const allProjectIds = groups.projects.flatMap((g) => g.sessions.map((s) => s.id));
    assert.deepEqual(allProjectIds, ["regular-1"]);
  });

  it("keeps every standalone workspace chat accessible without a synthetic empty project", () => {
    const sessions = [
      makeSession({ id: "pin", chat_kind: "standalone", cwd: "", pinned: 1 }),
      makeSession({ id: "one", chat_kind: "standalone", cwd: "", updated: 500 }),
      makeSession({ id: "two", chat_kind: "standalone", cwd: "", updated: 400 }),
      makeSession({ id: "prior", cwd: "", updated: 100 }),
      makeSession({ id: "legacy", chat_kind: "standalone", cwd: "F:\\subwake", updated: 200 }),
    ];
    const groups = groupSessions(sessions, registeredProjects, [], "");
    assert.deepEqual(groups.pinned.map(({ id }) => id), ["pin"]);
    assert.deepEqual(groups.loose.map(({ id }) => id), ["one", "two", "legacy", "prior"]);
    assert.equal(groups.projects.length, registeredProjects.length);
    assert(groups.projects.every(g => g.registered && g.sessions.length === 0));
  });

  it("deduplicates pinned sessions out of projects and loose workspaces", () => {
    const sessions = [
      makeSession({ id: "pin-proj", cwd: "F:\\subwake\\desktop\\electron-app", pinned: 1, updated: 500 }),
      makeSession({ id: "pin-loose", cwd: "C:\\Users\\Dev\\Subwake-Loose", pinned: 1, updated: 800 }),
      makeSession({ id: "normal-proj", cwd: "F:\\subwake\\desktop\\electron-app", pinned: 0, updated: 400 }),
      makeSession({ id: "normal-loose", cwd: "f:/scratch", pinned: 0, updated: 300 }),
    ];

    const groups = groupSessions(sessions, registeredProjects, looseRoots, "");
    assert.deepEqual(
      groups.pinned.map((s) => s.id),
      ["pin-loose", "pin-proj"]
    );
    assert.deepEqual(
      groups.loose.map((s) => s.id),
      ["normal-loose"]
    );
    const electronGroup = groups.projects.find((g) => g.projectId === "p-electron");
    assert.deepEqual(
      electronGroup.sessions.map((s) => s.id),
      ["normal-proj"]
    );
  });

  it("pins CLI chats before grouping, deduplicates full IDs and keeps project managers in their project", () => {
    const worker = new Map([["w", { name: "Local Runner", kind: "cli" }]]);
    const cli = overrides => ({ ...makeSession({ title: "Same", ...overrides }), acp_worker_id: "w" });
    const pinned = cli({ id: "same-prefix-1", updated: 300, pinned: 1 });
    const sessions = [
      cli({ id: "same-prefix-2", updated: 800 }),
      pinned,
      { ...pinned, pinned: 0 },
      cli({ id: "manager", project_id: "p-root" }),
      makeSession({ id: "other", updated: 500, pinned: 1 }),
    ];
    const group = query => groupSessions(sessions, registeredProjects, [], query, worker,
      { "p-root": { managerSessionId: "manager" } });
    const ids = rows => rows.map(row => row.id);
    const all = group("");
    assert.deepEqual(ids(all.pinned), ["other", "same-prefix-1"]);
    assert.deepEqual(ids(all.cli), ["same-prefix-2"]);
    assert.deepEqual(ids(all.projects.find(p => p.projectId === "p-root").sessions), ["manager"]);
    assert.deepEqual(ids(group(" local RUNNER ").pinned), ["same-prefix-1"]);
    pinned.pinned = 0;
    assert.deepEqual(ids(group("").cli), ["same-prefix-2", "same-prefix-1"]);
  });

  it("matches projects by longest normalized prefix and enforces path boundaries", () => {
    const sessions = [
      makeSession({ id: "in-nested-sub", cwd: "f:/subwake/desktop/electron-app/src/components", updated: 900 }),
      makeSession({ id: "in-parent-sub", cwd: "\\\\?\\F:\\Subwake\\codex-rs\\core\\", updated: 700 }),
      makeSession({ id: "sibling-prefix-trap", cwd: "F:\\subwake-other\\app", updated: 600 }),
      makeSession({ id: "unreg-1", cwd: "E:\\external\\repo", updated: 500 }),
      makeSession({ id: "unreg-2", cwd: "e:/external/repo/", updated: 550 }),
    ];

    const groups = groupSessions(sessions, registeredProjects, looseRoots, "");
    const electronGroup = groups.projects.find((g) => g.projectId === "p-electron");
    const rootGroup = groups.projects.find((g) => g.projectId === "p-root");
    const trapGroup = groups.projects.find((g) => g.key === "f:/subwake-other/app");
    const externalGroup = groups.projects.find((g) => g.key === "e:/external/repo");

    assert.deepEqual(electronGroup.sessions.map((s) => s.id), ["in-nested-sub"]);
    assert.deepEqual(rootGroup.sessions.map((s) => s.id), ["in-parent-sub"]);
    assert.equal(trapGroup.registered, false);
    assert.deepEqual(trapGroup.sessions.map((s) => s.id), ["sibling-prefix-trap"]);
    assert.equal(externalGroup.registered, false);
    assert.deepEqual(externalGroup.sessions.map((s) => s.id), ["unreg-2", "unreg-1"]);

    // Verify project ordering: most recent session activity first, then alphabetical label for empty projects
    assert.deepEqual(
      groups.projects.map((g) => g.id),
      [
        "project:p-electron",
        "project:p-root",
        "dir:f:/subwake-other/app",
        "dir:e:/external/repo",
        "project:p-empty",
      ]
    );
  });

  it("filters sessions and registered projects case-insensitively by title, label, or cwd", () => {
    const sessions = [
      makeSession({ id: "s1", title: "Refactor SVG Canvas", cwd: "F:\\subwake\\desktop\\electron-app", updated: 300 }),
      makeSession({ id: "s2", title: "Rust Runtime Pool", cwd: "F:\\subwake\\codex-rs", updated: 200 }),
      makeSession({ id: "s3", title: "Quick Scratchpad", cwd: "F:\\scratch", updated: 100 }),
    ];

    const byTitle = groupSessions(sessions, registeredProjects, looseRoots, "  svg CANVAS  ");
    assert.deepEqual(byTitle.projects.map((g) => g.projectId), ["p-electron"]);
    assert.deepEqual(byTitle.projects[0].sessions.map((s) => s.id), ["s1"]);
    assert.equal(byTitle.loose.length, 0);

    // Matching an empty registered project by label retains it while hiding unrelated empty projects
    const byEmptyProjectLabel = groupSessions(sessions, registeredProjects, looseRoots, "EMPTY repo");
    assert.deepEqual(byEmptyProjectLabel.projects.map((g) => g.projectId), ["p-empty"]);
    assert.equal(byEmptyProjectLabel.projects[0].sessions.length, 0);

    // Matching by cwd finds loose sessions as well
    const byLooseCwd = groupSessions(sessions, registeredProjects, looseRoots, "SCRATCH");
    assert.deepEqual(byLooseCwd.loose.map((s) => s.id), ["s3"]);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. mergeCoordinatorState                                                   */
/* -------------------------------------------------------------------------- */

describe("mergeCoordinatorState", () => {
  it("returns incoming directly when previous is null", () => {
    const incoming = makeCoordinatorState({
      full: false,
      messages: [makeMessage({ id: "m1", created: 10 })],
    });
    const merged = mergeCoordinatorState(null, incoming);
    assert.strictEqual(merged, incoming);
  });

  it("performs incremental upsert, keeps older messages, and sorts ascending by created", () => {
    const prev = makeCoordinatorState({
      revision: 10,
      selected: "sess-A",
      messages: [
        makeMessage({ id: "m2", text: "second", created: 200 }),
        makeMessage({ id: "m1", text: "first", created: 100 }),
        makeMessage({ id: "m3", text: "streaming...", status: "inProgress", created: 300 }),
      ],
    });
    const incoming = makeCoordinatorState({
      revision: 11,
      full: false,
      selected: "sess-A",
      messages: [
        makeMessage({ id: "m3", text: "streaming complete", status: "completed", created: 300 }),
        makeMessage({ id: "m4", text: "fourth", created: 250 }),
      ],
    });

    const merged = mergeCoordinatorState(prev, incoming);
    assert.equal(merged.revision, 11);
    assert.deepEqual(
      merged.messages.map((m) => ({ id: m.id, text: m.text, created: m.created })),
      [
        { id: "m1", text: "first", created: 100 },
        { id: "m2", text: "second", created: 200 },
        { id: "m4", text: "fourth", created: 250 },
        { id: "m3", text: "streaming complete", created: 300 },
      ]
    );
  });

  it("enforces the 500-message retention cap keeping the most recent messages", () => {
    const prevMessages = Array.from({ length: 450 }, (_, idx) =>
      makeMessage({ id: `old-${idx}`, text: `old ${idx}`, created: idx + 1 })
    );
    const incomingMessages = Array.from({ length: 100 }, (_, idx) =>
      makeMessage({ id: `new-${idx}`, text: `new ${idx}`, created: 451 + idx })
    );

    const prev = makeCoordinatorState({ selected: "sess-cap", messages: prevMessages });
    const incoming = makeCoordinatorState({
      full: false,
      selected: "sess-cap",
      messages: incomingMessages,
    });

    const merged = mergeCoordinatorState(prev, incoming);
    assert.equal(merged.messages.length, 500);
    assert.equal(merged.messages[0].id, "old-50");
    assert.equal(merged.messages[0].created, 51);
    assert.equal(merged.messages[499].id, "new-99");
    assert.equal(merged.messages[499].created, 550);
  });

  it("resets completely when full is true or selected session changes", () => {
    const prev = makeCoordinatorState({
      selected: "sess-A",
      messages: [
        makeMessage({ id: "m1", created: 10 }),
        makeMessage({ id: "m2", created: 20 }),
      ],
    });

    const fullPayload = makeCoordinatorState({
      full: true,
      selected: "sess-A",
      messages: [makeMessage({ id: "m-fresh", created: 30 })],
    });
    assert.deepEqual(
      mergeCoordinatorState(prev, fullPayload).messages.map((m) => m.id),
      ["m-fresh"]
    );

    const switchedSession = makeCoordinatorState({
      full: false,
      selected: "sess-B",
      messages: [makeMessage({ id: "m-b1", session_id: "sess-B", created: 40 })],
    });
    assert.deepEqual(
      mergeCoordinatorState(prev, switchedSession).messages.map((m) => m.id),
      ["m-b1"]
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 4. groupConversationMessages                                               */
/* -------------------------------------------------------------------------- */

describe("groupConversationMessages", () => {
  it("filters out worker messages and empty attachment-less assistant messages", () => {
    const messages = [
      makeMessage({ id: "u1", role: "user", text: "Build feature", created: 1 }),
      makeMessage({ id: "w1", role: "worker", text: "Internal worker payload", created: 2 }),
      makeMessage({ id: "a-empty", role: "assistant", text: "   \n\t  ", created: 3 }),
      makeMessage({ id: "a-empty-arr", role: "assistant", text: "", attachments: [], created: 4 }),
      makeMessage({
        id: "a-attach",
        role: "assistant",
        text: "  ",
        attachments: [{ index: 0, name: "diagram.svg", kind: "svg" }],
        created: 5,
      }),
      makeMessage({ id: "a-final", role: "assistant", phase: "final_answer", text: "Done!", created: 6 }),
    ];

    const blocks = groupConversationMessages(messages);
    assert.equal(blocks.length, 3);
    assert.deepEqual(
      blocks.map((b) => (b.kind === "message" ? b.message.id : b.id)),
      ["u1", "a-attach", "a-final"]
    );
  });

  it("groups consecutive progress and commentary messages and uses the last non-empty progress summary", () => {
    const messages = [
      makeMessage({ id: "u1", role: "user", text: "Analyze repo", created: 1 }),
      makeMessage({ id: "p1", role: "progress", text: "  Scanning files  ", created: 2 }),
      makeMessage({ id: "w1", role: "worker", text: "ignored between process items", created: 3 }),
      makeMessage({ id: "c1", role: "assistant", phase: "commentary", text: "Found 4 crates", created: 4 }),
      makeMessage({ id: "p2", role: "progress", text: "Running cargo check", created: 5 }),
      makeMessage({ id: "p3", role: "progress", text: "   ", created: 6 }),
      makeMessage({ id: "c2", role: "assistant", phase: "commentary", text: "Almost ready", created: 7 }),
      makeMessage({ id: "a1", role: "assistant", phase: "final_answer", text: "All green.", created: 8 }),
      makeMessage({ id: "c3", role: "assistant", phase: "commentary", text: "Solo commentary", created: 9 }),
    ];

    const blocks = groupConversationMessages(messages);
    assert.equal(blocks.length, 4);

    assert.equal(blocks[0].kind, "message");
    assert.equal(blocks[0].message.id, "u1");

    assert.equal(blocks[1].kind, "process");
    assert.equal(blocks[1].id, "proc:p1");
    assert.equal(blocks[1].summary, "Running cargo check");
    assert.deepEqual(
      blocks[1].messages.map((m) => m.id),
      ["p1", "c1", "p2", "p3", "c2"]
    );

    assert.equal(blocks[2].kind, "message");
    assert.equal(blocks[2].message.id, "a1");

    assert.equal(blocks[3].kind, "process");
    assert.equal(blocks[3].id, "proc:c3");
    assert.equal(blocks[3].summary, null);
    assert.deepEqual(blocks[3].messages.map((m) => m.id), ["c3"]);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. messageDisplayText                                                      */
/* -------------------------------------------------------------------------- */

describe("messageDisplayText", () => {
  it("strips subwake/qq directive lines and collapses extra blank lines", () => {
    const raw = [
      "Intro paragraph",
      "[[subwake-file:F:\\subwake\\report.pdf]]",
      "   [[subwake-image:F:\\subwake\\chart.svg]]   ",
      "[[qq-image:/tmp/pic.png]]",
      "[[qq-file:C:\\Users\\a\\doc.txt]]",
      "",
      "",
      "",
      "Closing line",
    ].join("\n");

    assert.equal(messageDisplayText(raw), "Intro paragraph\n\nClosing line");
  });

  it("strips local Markdown images across Windows, POSIX, UNC, file:, and angle-bracket targets", () => {
    const raw = [
      "Preview:",
      "![win](F:\\subwake\\out\\arch.png)",
      "![unix](/var/tmp/plot.svg)",
      "![unc](\\\\server\\share\\snap.jpg)",
      "![uri](file:///C:/tmp/a.png)",
      "![spaced](<C:\\My Folder\\screen shot.png>)",
      "After preview.",
    ].join("\n");

    assert.equal(messageDisplayText(raw), "Preview:\n\nAfter preview.");
  });

  it("keeps link labels for local Markdown file links while preserving external https:// links & images", () => {
    const raw = [
      "See [format.ts](F:\\subwake\\desktop\\electron-app\\src\\lib\\format.ts)",
      "and [spec v2](/tmp/docs/spec (v2).md)",
      "and [design doc](<C:\\Users\\Dev\\Design Doc.pdf>).",
      "External link: [Subwake Docs](https://example.com/docs/guide?v=1)",
      "External image: ![Badge](https://img.example.com/build.svg)",
      "Anchor link: [Jump](#summary)",
    ].join("\n");

    assert.equal(
      messageDisplayText(raw),
      [
        "See format.ts",
        "and spec v2",
        "and design doc.",
        "External link: [Subwake Docs](https://example.com/docs/guide?v=1)",
        "External image: ![Badge](https://img.example.com/build.svg)",
        "Anchor link: [Jump](#summary)",
      ].join("\n")
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 6. buildTaskPlans                                                          */
/* -------------------------------------------------------------------------- */

describe("buildTaskPlans", () => {
  it("returns empty array when no tasks are provided", () => {
    assert.deepEqual(buildTaskPlans([], [], "root-thread"), []);
  });

  it("computes topological DAG step layers, parallel grouping, subagent binding, and dependency titles", () => {
    const rootThreadId = "thr-root";
    const agents = [
      { thread_id: rootThreadId, name: "Coordinator", model: "gpt-5" },
      { thread_id: "thr-worker-1", name: "Rust Worker", model: "o4-mini" },
      { thread_id: "thr-worker-2", name: "UI Worker", model: "claude-sonnet" },
    ];

    const tasks = [
      // Deliberately out of created_at order to verify sorting
      makeTask({
        id: "t-final",
        request_id: "req-alpha",
        title: "Final Integration",
        depends_on: ["t-b", "t-c", "missing-dep-1234567890"],
        state: "pending",
        owner: "thr-worker-2",
        created_at: 400,
      }),
      makeTask({
        id: "t-b",
        request_id: "req-alpha",
        title: "Build Backend",
        depends_on: ["t-a"],
        state: "completed",
        owner: "thr-worker-1",
        created_at: 200,
      }),
      makeTask({
        id: "t-c",
        request_id: "req-alpha",
        title: "Build Frontend",
        depends_on: ["t-a"],
        state: "running",
        owner: "thr-worker-2",
        created_at: 250,
      }),
      makeTask({
        id: "t-a",
        request_id: "req-alpha",
        title: "Design Protocol",
        depends_on: [],
        state: "completed",
        owner: rootThreadId, // Owned by root coordinator -> subagent should be null
        created_at: 100,
      }),
      // Separate request plan that references a task from req-alpha (external to its own plan)
      makeTask({
        id: "t-other",
        request_id: "",
        title: "Follow-up Audit",
        depends_on: ["t-final"],
        state: "ready",
        owner: "thr-unknown",
        created_at: 500,
      }),
    ];

    const plans = buildTaskPlans(tasks, agents, rootThreadId);
    assert.equal(plans.length, 2);

    const alpha = plans[0];
    assert.equal(alpha.id, "req-alpha");
    assert.equal(alpha.total, 4);
    assert.equal(alpha.done, 2);
    assert.deepEqual(
      alpha.steps.map((s) => ({
        step: s.step,
        ids: s.nodes.map((n) => n.task.id),
      })),
      [
        { step: 0, ids: ["t-a"] },
        { step: 1, ids: ["t-b", "t-c"] },
        { step: 2, ids: ["t-final"] },
      ]
    );

    // Root thread owner must NOT attach as subagent
    assert.equal(alpha.steps[0].nodes[0].subagent, null);
    // Worker subagents attach cleanly
    assert.equal(alpha.steps[1].nodes[0].subagent?.thread_id, "thr-worker-1");
    assert.equal(alpha.steps[1].nodes[1].subagent?.thread_id, "thr-worker-2");
    // Dependency titles resolve known tasks & fall back to 8-char ID prefix for unknown deps
    assert.deepEqual(alpha.steps[2].nodes[0].dependencyTitles, [
      "Build Backend",
      "Build Frontend",
      "missing-",
    ]);

    // Second plan defaults id to "plan", resolves cross-plan dependency title, and puts node at step 0
    const fallbackPlan = plans[1];
    assert.equal(fallbackPlan.id, "plan");
    assert.equal(fallbackPlan.done, 0);
    assert.equal(fallbackPlan.total, 1);
    assert.equal(fallbackPlan.steps[0].step, 0);
    assert.equal(fallbackPlan.steps[0].nodes[0].subagent, null);
    assert.deepEqual(fallbackPlan.steps[0].nodes[0].dependencyTitles, ["Final Integration"]);
  });

  it("handles uneven DAG depths using longest path (critical path)", () => {
    const tasks = [
      makeTask({ id: "t1", title: "Step A", depends_on: [], created_at: 1 }),
      makeTask({ id: "t2", title: "Step B", depends_on: ["t1"], created_at: 2 }),
      makeTask({ id: "t3", title: "Step C", depends_on: ["t2"], created_at: 3 }),
      makeTask({ id: "t4", title: "Join", depends_on: ["t1", "t3"], created_at: 4 }),
    ];

    const [plan] = buildTaskPlans(tasks, [], null);
    const stepById = Object.fromEntries(
      plan.steps.flatMap((s) => s.nodes.map((n) => [n.task.id, n.step]))
    );
    assert.deepEqual(stepById, { t1: 0, t2: 1, t3: 2, t4: 3 });
  });

  it("remains resilient to self-cycles and mutual dependency cycles without throwing", () => {
    const tasks = [
      makeTask({ id: "self", request_id: "cyc", title: "Self Loop", depends_on: ["self"], created_at: 1 }),
      makeTask({ id: "cyc-a", request_id: "cyc", title: "Cycle A", depends_on: ["cyc-b"], created_at: 2 }),
      makeTask({ id: "cyc-b", request_id: "cyc", title: "Cycle B", depends_on: ["cyc-a"], created_at: 3 }),
    ];

    const plans = buildTaskPlans(tasks, [], null);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].total, 3);
    const allIds = plans[0].steps.flatMap((s) => s.nodes.map((n) => n.task.id)).sort();
    assert.deepEqual(allIds, ["cyc-a", "cyc-b", "self"]);
  });
});

/* -------------------------------------------------------------------------- */
/* 7. mergeHistoryResults                                                     */
/* -------------------------------------------------------------------------- */

describe("mergeHistoryResults", () => {
  it("deduplicates by thread.id, preserves existing snippets, upgrades missing snippets, and sorts by updatedAt desc", () => {
    const existing = [
      { thread: { id: "t-1", updatedAt: 100 }, snippet: "existing match snippet" },
      { thread: { id: "t-2", updatedAt: 300 }, snippet: "" },
      { thread: { id: "t-3", updatedAt: 200 }, snippet: "keep me" },
    ];
    const incoming = [
      // Duplicate with existing non-empty snippet -> keep existing
      { thread: { id: "t-1", updatedAt: 999 }, snippet: "new overwrite attempt" },
      // Duplicate where existing snippet was empty -> upgrade with incoming snippet
      { thread: { id: "t-2", updatedAt: 300 }, snippet: "upgraded snippet" },
      // New item with same updatedAt as t-2 -> tiebreaker by id descending ("t-9" > "t-2")
      { thread: { id: "t-9", updatedAt: 300 }, snippet: "brand new" },
      // Missing updatedAt defaults to 0 (sorts last)
      { thread: { id: "t-0" }, snippet: "oldest" },
    ];

    const merged = mergeHistoryResults(existing, incoming);
    assert.deepEqual(
      merged.map((e) => ({ id: e.thread.id, snippet: e.snippet, updatedAt: e.thread.updatedAt })),
      [
        { id: "t-9", snippet: "brand new", updatedAt: 300 },
        { id: "t-2", snippet: "upgraded snippet", updatedAt: 300 },
        { id: "t-3", snippet: "keep me", updatedAt: 200 },
        { id: "t-1", snippet: "existing match snippet", updatedAt: 100 },
        { id: "t-0", snippet: "oldest", updatedAt: undefined },
      ]
    );
  });
});

/* -------------------------------------------------------------------------- */
/* 8. highlightCode                                                           */
/* -------------------------------------------------------------------------- */

describe("highlightCode", () => {
  function stripValidHighlightSpans(html) {
    return html
      .replace(/<span class="hl-(?:kw|str|num|cmt|type|prop|add|del|meta)">/g, "")
      .replace(/<\/span>/g, "");
  }

  it("safely HTML-escapes XSS payloads across all supported languages", () => {
    const xssPayload = `<script>alert("xss")</script>\n<img src=x onerror="fetch('http://evil')">&amp;`;
    const languages = ["", "plain", "ts", "tsx", "rust", "py", "json", "diff", "html", "svg", "sql", "bash"];

    for (const lang of languages) {
      const rendered = highlightCode(xssPayload, lang);
      assert.equal(
        rendered.includes("<script"),
        false,
        `Raw <script> leaked in lang="${lang}": ${rendered}`
      );
      assert.equal(
        rendered.includes("<img"),
        false,
        `Raw <img> leaked in lang="${lang}": ${rendered}`
      );
      const stripped = stripValidHighlightSpans(rendered);
      assert.equal(
        stripped.includes("<"),
        false,
        `Unexpected raw '<' outside valid hl-* spans in lang="${lang}": ${stripped}`
      );
      assert.equal(
        stripped.includes(">"),
        false,
        `Unexpected raw '>' outside valid hl-* spans in lang="${lang}": ${stripped}`
      );
    }
  });

  it("highlights TypeScript keywords, types, strings, numbers, and comments without treating # as comment", () => {
    const code = [
      "// load state",
      "const count: Promise<number> = 42;",
      "return `hello ${name}` + #privateField;",
    ].join("\n");

    const html = highlightCode(code, "ts");
    assert.ok(html.includes('<span class="hl-cmt">// load state</span>'));
    assert.ok(html.includes('<span class="hl-kw">const</span>'));
    assert.ok(html.includes('<span class="hl-type">Promise</span>'));
    assert.ok(html.includes('<span class="hl-num">42</span>'));
    assert.ok(html.includes('<span class="hl-kw">return</span>'));
    assert.ok(html.includes('<span class="hl-str">`hello ${name}`</span>'));
    assert.equal(html.includes('<span class="hl-cmt">#privateField'), false);
  });

  it("highlights Rust keywords, types, comments, and preserves #[attribute] without hl-cmt", () => {
    const code = [
      "#[derive(Debug)]",
      "pub async fn run(mut x: Result<String, i32>) {",
      "  // execute",
      "  let n = 3.14;",
      "}",
    ].join("\n");

    const html = highlightCode(code, "rust");
    assert.equal(html.includes('<span class="hl-cmt">#[derive'), false);
    assert.ok(html.includes('<span class="hl-kw">pub</span>'));
    assert.ok(html.includes('<span class="hl-kw">async</span>'));
    assert.ok(html.includes('<span class="hl-kw">fn</span>'));
    assert.ok(html.includes('<span class="hl-kw">mut</span>'));
    assert.ok(html.includes('<span class="hl-type">Result</span>'));
    assert.ok(html.includes('<span class="hl-type">String</span>'));
    assert.ok(html.includes('<span class="hl-cmt">// execute</span>'));
    assert.ok(html.includes('<span class="hl-num">3.14</span>'));
  });

  it("highlights Python keywords, # comments, strings, booleans, and classes", () => {
    const code = [
      "# compute score",
      "def evaluate(item: TaskNode):",
      "    if item is None:",
      "        return False",
      "    return 'ok'",
    ].join("\n");

    const html = highlightCode(code, "python");
    assert.ok(html.includes('<span class="hl-cmt"># compute score</span>'));
    assert.ok(html.includes('<span class="hl-kw">def</span>'));
    assert.ok(html.includes('<span class="hl-type">TaskNode</span>'));
    assert.ok(html.includes('<span class="hl-kw">None</span>'));
    assert.ok(html.includes('<span class="hl-kw">False</span>'));
    assert.ok(html.includes(`<span class="hl-str">'ok'</span>`));
  });

  it("highlights JSON property keys, string values, booleans/null, and numeric literals", () => {
    const code = `{"model": "gpt-5", "ok": true, "err": null, "temp": -0.25, "strNum": "123"}`;
    const html = highlightCode(code, "json");

    assert.ok(html.includes('<span class="hl-prop">&quot;model&quot;</span>:'));
    assert.ok(html.includes('<span class="hl-str">&quot;gpt-5&quot;</span>'));
    assert.ok(html.includes('<span class="hl-kw">true</span>'));
    assert.ok(html.includes('<span class="hl-kw">null</span>'));
    assert.ok(html.includes('<span class="hl-num">-0.25</span>'));
    assert.ok(html.includes('<span class="hl-str">&quot;123&quot;</span>'));
    assert.equal(html.includes('<span class="hl-num">123</span>'), false);
  });

  it("highlights Diff metadata, hunk headers, additions, deletions, and escapes context", () => {
    const code = [
      "--- a/app.tsx",
      "+++ b/app.tsx",
      "@@ -1,3 +1,3 @@",
      " const safe = a < b;",
      "-const oldVal = 1;",
      "+const newVal = 2;",
    ].join("\n");

    const html = highlightCode(code, "diff");
    assert.ok(html.includes('<span class="hl-meta">--- a/app.tsx</span>'));
    assert.ok(html.includes('<span class="hl-meta">+++ b/app.tsx</span>'));
    assert.ok(html.includes('<span class="hl-kw">@@ -1,3 +1,3 @@</span>'));
    assert.ok(html.includes(" const safe = a &lt; b;"));
    assert.ok(html.includes('<span class="hl-del">-const oldVal = 1;</span>'));
    assert.ok(html.includes('<span class="hl-add">+const newVal = 2;</span>'));
  });

  it("returns pure escaped text without spans for plain/unknown languages", () => {
    const html = highlightCode(`const x = "a & b" < c;`, "unknown-lang");
    assert.equal(html, "const x = &quot;a &amp; b&quot; &lt; c;");
    assert.equal(html.includes("<span"), false);
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Supporting Format Helpers                                               */
/* -------------------------------------------------------------------------- */

describe("supporting format utilities", () => {
  it("normalizes Windows extended paths, basenames, SVG paths, and class names", () => {
    assert.equal(normalizePath("\\\\?\\F:\\Subwake\\Desktop\\"), "f:/subwake/desktop");
    assert.equal(basename("F:\\subwake\\desktop\\electron-app\\"), "electron-app");
    assert.equal(isSvgPath("assets/hero.SVG "), true);
    assert.equal(isSvgPath("assets/hero.png"), false);
    assert.equal(cn("a", false, null, undefined, "b"), "a b");
  });

  it("maps status tones, session activity keys, model efforts, and bytes formatting", () => {
    assert.equal(statusTone("completed"), "done");
    assert.equal(statusTone("recovery_failed"), "error");
    assert.equal(statusTone("waiting_user"), "warn");
    assert.equal(statusTone("tool_running"), "active");
    assert.equal(statusTone("cancelled"), "idle");
    assert.equal(ACTIVE_AGENT_STATUSES.has("waiting_agents"), true);

    assert.equal(sessionActivityKey(makeSession({ paused: 1, running: true })), "status.pausedWithAgents");
    assert.equal(sessionActivityKey(makeSession({ paused: 1, running: false })), "status.paused");
    assert.equal(sessionActivityKey(makeSession({ status: "waiting_user" })), "status.waiting_user");
    assert.equal(sessionActivityKey(makeSession({ error: "boom" })), "status.error");
    assert.equal(sessionActivityKey(makeSession({ pending_count: 2 })), "status.queued");

    assert.deepEqual(
      modelEfforts({
        id: "m1",
        supportedReasoningEfforts: ["low", { reasoningEffort: "medium" }, { effort: "high" }],
      }),
      ["low", "medium", "high"]
    );
    assert.equal(resolveModelDisplayName([{ id: "m1", displayName: "Model One" }], "m1"), "Model One");
    assert.deepEqual(parseSessionOptions('{"sandbox":"readOnly"}'), { sandbox: "readOnly" });
    assert.deepEqual(parseSessionOptions("{bad-json"), {});

    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");
    assert.equal(formatBytes(undefined), "");
  });

  it("computes live reply activity messages in priority order", () => {
    const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);
    const session = makeSession({ status: "model" });

    assert.equal(
      computeReplyActivity(makeCoordinatorState({ inbox: [{ id: "1", kind: "user", status: "uncertain", error: null }] }), session, 100_000, t),
      "activity.checkingDelivery"
    );
    assert.equal(
      computeReplyActivity(makeCoordinatorState({ activity: { retrying: true, retries: 3 } }), session, 100_000, t),
      'activity.retryingCount:{"count":3}'
    );
    assert.equal(
      computeReplyActivity(makeCoordinatorState({ activity: { stalled: true, silent_seconds: 90 } }), session, 100_000, t),
      'activity.stalled:{"seconds":90}'
    );
    assert.equal(
      computeReplyActivity(makeCoordinatorState({ awaitingReplySince: 80 }), session, 100_000, t),
      'activity.thinkingElapsed:{"seconds":20}'
    );
    assert.equal(
      computeReplyActivity(makeCoordinatorState({ awaitingReplySince: 95 }), session, 100_000, t),
      "activity.thinkingReceived"
    );
    assert.equal(
      computeReplyActivity(makeCoordinatorState({ runtime: "recovering" }), session, 100_000, t),
      null
    );
  });

  it("shows time divider only on first message or >= 10 minute gap", () => {
    assert.equal(TIME_DIVIDER_GAP_SECONDS, 600);
    assert.equal(shouldShowTimeDivider(null, 1_700_000_000), true);
    assert.equal(shouldShowTimeDivider(undefined, 1_700_000_000), true);
    assert.equal(shouldShowTimeDivider(1_700_000_000, null), false);
    assert.equal(shouldShowTimeDivider(1_700_000_000, 1_700_000_000), false);
    assert.equal(shouldShowTimeDivider(1_700_000_000, 1_700_000_599), false);
    assert.equal(shouldShowTimeDivider(1_700_000_000, 1_700_000_600), true);
    assert.equal(shouldShowTimeDivider(1_700_000_000, 1_700_003_600), true);

    const sameDayNow = new Date(2026, 10, 23, 21, 0, 0).getTime();
    const sameDaySec = Math.floor(new Date(2026, 10, 23, 20, 54, 0).getTime() / 1000);
    const otherDaySec = Math.floor(new Date(2026, 10, 20, 14, 15, 0).getTime() / 1000);
    const todayLabel = formatTimeDivider(sameDaySec, "en-US", sameDayNow);
    const olderLabel = formatTimeDivider(otherDaySec, "en-US", sameDayNow);
    assert.ok(todayLabel.length > 0 && todayLabel.includes("54"));
    assert.ok(olderLabel.length > 0 && olderLabel.includes("Nov"));
    assert.equal(formatTimeDivider(null, "en-US", sameDayNow), "");
  });
});

/* -------------------------------------------------------------------------- */
/* 10. groupCodexThreads                                                      */
/* -------------------------------------------------------------------------- */

describe("groupCodexThreads", () => {
  const registeredProjects = [
    {
      id: "proj-root",
      label: "Subwake Root",
      cwd: "F:\\subwake",
      registered: true,
      position: 0,
    },
    {
      id: "proj-electron",
      label: "Electron App",
      cwd: "F:\\subwake\\desktop\\electron-app",
      roots: ["F:\\subwake\\desktop\\shared-ui"],
      registered: true,
      position: 1,
    },
    {
      id: "proj-empty",
      label: "Empty Sandbox",
      cwd: "D:\\repos\\empty-sandbox",
      registered: true,
      position: 2,
    },
  ];

  const projectlessRoots = ["F:\\CodexChats", "D:\\TempScratch\\"];

  it("collects pinned threads from pinnedThreadIds and native Pinned section, respects unpinnedThreadIds override, and excludes pinned from recent/projects/projectless", () => {
    const threads = [
      makeNativeThread({
        id: "pin-legacy",
        cwd: "F:\\subwake\\desktop\\electron-app",
        updatedAt: 500,
      }),
      makeNativeThread({
        id: "pin-native",
        cwd: "F:\\CodexChats\\2026-11-24\\wo",
        section: { id: "sec-1", name: "  Pinned " },
        sectionEnteredAt: 900,
        updatedAt: 400,
      }),
      makeNativeThread({
        id: "override-unpin-native",
        cwd: "F:\\subwake",
        section: { id: "sec-1", name: "Pinned" },
        updatedAt: 700,
      }),
      makeNativeThread({
        id: "override-unpin-legacy",
        cwd: "F:\\CodexChats\\2026-11-24\\quick",
        updatedAt: 600,
      }),
      makeNativeThread({
        id: "other-section",
        cwd: "F:\\subwake",
        section: { id: "sec-2", name: "Archive" },
        updatedAt: 300,
      }),
    ];

    const grouped = groupCodexThreads(threads, {
      registeredProjects,
      pinnedThreadIds: ["pin-legacy", "override-unpin-legacy"],
      unpinnedThreadIds: ["override-unpin-native", "override-unpin-legacy"],
      projectlessRoots,
    });

    // Pinned sorted descending by sectionEnteredAt || recencyAt || updatedAt
    assert.deepEqual(
      grouped.pinned.map((t) => t.id),
      ["pin-native", "pin-legacy"]
    );

    // Pinned threads must NEVER appear in recent, projects, or projectless
    const pinnedSet = new Set(["pin-native", "pin-legacy"]);
    assert.equal(grouped.recent.some((t) => pinnedSet.has(t.id)), false);
    assert.equal(grouped.projectless.some((t) => pinnedSet.has(t.id)), false);
    assert.equal(
      grouped.projects.flatMap((g) => g.threads).some((t) => pinnedSet.has(t.id)),
      false
    );

    // Unpinned overrides return to recent + their respective buckets
    assert.deepEqual(
      grouped.recent.map((t) => t.id),
      ["override-unpin-native", "override-unpin-legacy", "other-section"]
    );
    assert.deepEqual(
      grouped.projectless.map((t) => t.id),
      ["override-unpin-legacy"]
    );
    const rootGroup = grouped.projects.find((g) => g.projectId === "proj-root");
    assert.deepEqual(
      rootGroup.threads.map((t) => t.id),
      ["override-unpin-native", "other-section"]
    );

    // Metadata still classifies pinned threads accurately
    assert.deepEqual(grouped.metaByThreadId["pin-legacy"], {
      isProjectless: false,
      isPinned: true,
      projectGroupId: "project:proj-electron",
      projectLabel: "Electron App",
    });
    assert.deepEqual(grouped.metaByThreadId["pin-native"], {
      isProjectless: true,
      isPinned: true,
      projectGroupId: null,
      projectLabel: null,
    });
    assert.equal(grouped.metaByThreadId["override-unpin-native"].isPinned, false);
    assert.equal(grouped.metaByThreadId["override-unpin-legacy"].isPinned, false);
  });

  it("separates projectless threads via projectlessThreadIds and projectlessRoots without creating fake project groups", () => {
    const threads = [
      makeNativeThread({
        id: "chat-wo",
        cwd: "F:\\CodexChats\\2026-11-24\\wo",
        updatedAt: 900,
      }),
      makeNativeThread({
        id: "chat-custom-root",
        cwd: "d:/tempscratch/2026-11-24/notes",
        updatedAt: 850,
      }),
      makeNativeThread({
        id: "chat-explicit-id",
        cwd: "F:\\subwake\\desktop\\electron-app",
        updatedAt: 800,
      }),
      makeNativeThread({
        id: "chat-loose-segment",
        cwd: "C:\\Users\\Dev\\loose-workspace\\session-7",
        updatedAt: 750,
      }),
      makeNativeThread({
        id: "chat-empty-cwd",
        cwd: "",
        updatedAt: 700,
      }),
      makeNativeThread({
        id: "real-proj-chat",
        cwd: "F:\\subwake\\desktop\\electron-app",
        updatedAt: 650,
      }),
    ];

    const grouped = groupCodexThreads(threads, {
      registeredProjects: [
        ...registeredProjects,
        // Accidentally registered scratch root should also be skipped
        {
          id: "proj-accidental-scratch",
          label: "wo",
          cwd: "F:\\CodexChats\\2026-11-24\\wo",
          registered: true,
          position: 99,
        },
      ],
      projectlessThreadIds: ["chat-explicit-id"],
      projectlessRoots,
    });

    assert.deepEqual(
      grouped.projectless.map((t) => t.id),
      [
        "chat-wo",
        "chat-custom-root",
        "chat-explicit-id",
        "chat-loose-segment",
        "chat-empty-cwd",
      ]
    );

    // None of the scratch folders ("wo", "notes", "session-7") may become fake projects
    const projectLabels = grouped.projects.map((g) => g.label.toLowerCase());
    assert.equal(projectLabels.includes("wo"), false);
    assert.equal(projectLabels.includes("notes"), false);
    assert.equal(projectLabels.includes("session-7"), false);

    for (const id of [
      "chat-wo",
      "chat-custom-root",
      "chat-explicit-id",
      "chat-loose-segment",
      "chat-empty-cwd",
    ]) {
      assert.deepEqual(grouped.metaByThreadId[id], {
        isProjectless: true,
        isPinned: false,
        projectGroupId: null,
        projectLabel: null,
      });
    }

    // Real project thread remains in Electron App
    const electronGroup = grouped.projects.find((g) => g.projectId === "proj-electron");
    assert.deepEqual(
      electronGroup.threads.map((t) => t.id),
      ["real-proj-chat"]
    );
    assert.deepEqual(grouped.metaByThreadId["real-proj-chat"], {
      isProjectless: false,
      isPinned: false,
      projectGroupId: "project:proj-electron",
      projectLabel: "Electron App",
    });
  });

  it("matches real projects via thread.projectId, threadProjectAssignments, longest normalized cwd prefix, and discovers unregistered project dirs", () => {
    const threads = [
      makeNativeThread({
        id: "via-project-id",
        projectId: "proj-empty",
        cwd: "C:\\worktrees\\detached-branch",
        updatedAt: 1000,
      }),
      makeNativeThread({
        id: "via-legacy-assignment",
        cwd: "C:\\worktrees\\legacy-assigned",
        updatedAt: 950,
      }),
      makeNativeThread({
        id: "via-longest-prefix",
        cwd: "\\\\?\\F:\\Subwake\\Desktop\\electron-app\\src\\pages\\",
        updatedAt: 900,
      }),
      makeNativeThread({
        id: "via-secondary-root",
        cwd: "f:/subwake/desktop/shared-ui/icons",
        updatedAt: 850,
      }),
      makeNativeThread({
        id: "via-parent-prefix",
        cwd: "F:\\subwake\\codex-rs\\core",
        updatedAt: 800,
      }),
      makeNativeThread({
        id: "sibling-prefix-trap",
        cwd: "F:\\subwake-other\\service",
        updatedAt: 750,
      }),
      makeNativeThread({
        id: "discovered-a",
        cwd: "E:\\external\\alpha-repo",
        updatedAt: 700,
      }),
      makeNativeThread({
        id: "discovered-b",
        cwd: "e:/external/alpha-repo/",
        updatedAt: 720,
      }),
    ];

    const grouped = groupCodexThreads(threads, {
      registeredProjects,
      projectlessRoots,
      threadProjectAssignments: {
        "via-legacy-assignment": { projectKind: "local", projectId: "proj-root" },
      },
    });

    const emptyGroup = grouped.projects.find((g) => g.projectId === "proj-empty");
    const electronGroup = grouped.projects.find((g) => g.projectId === "proj-electron");
    const rootGroup = grouped.projects.find((g) => g.projectId === "proj-root");
    const trapGroup = grouped.projects.find((g) => g.key === "f:/subwake-other/service");
    const discoveredGroup = grouped.projects.find((g) => g.key === "e:/external/alpha-repo");

    assert.deepEqual(emptyGroup.threads.map((t) => t.id), ["via-project-id"]);
    assert.deepEqual(
      rootGroup.threads.map((t) => t.id),
      ["via-legacy-assignment", "via-parent-prefix"]
    );
    assert.deepEqual(
      electronGroup.threads.map((t) => t.id),
      ["via-longest-prefix", "via-secondary-root"]
    );

    assert.equal(trapGroup.registered, false);
    assert.equal(trapGroup.label, "service");
    assert.deepEqual(trapGroup.threads.map((t) => t.id), ["sibling-prefix-trap"]);

    assert.equal(discoveredGroup.registered, false);
    assert.equal(discoveredGroup.id, "dir:e:/external/alpha-repo");
    assert.equal(discoveredGroup.label, "alpha-repo");
    assert.deepEqual(
      discoveredGroup.threads.map((t) => t.id),
      ["discovered-b", "discovered-a"]
    );
  });

  it("orders recent non-pinned threads by descending recencyAt/updatedAt/createdAt with accurate metaByThreadId labels", () => {
    const threads = [
      makeNativeThread({
        id: "t-created-only",
        cwd: "F:\\subwake",
        createdAt: 500,
        updatedAt: 0,
      }),
      makeNativeThread({
        id: "t-recency-newest",
        cwd: "F:\\CodexChats\\2026-11-24\\wo",
        createdAt: 100,
        updatedAt: 200,
        recencyAt: 999,
      }),
      makeNativeThread({
        id: "t-updated-middle",
        cwd: "F:\\subwake\\desktop\\electron-app",
        createdAt: 100,
        updatedAt: 750,
      }),
      makeNativeThread({
        id: "t-discovered",
        cwd: "E:\\tools\\cli-kit",
        createdAt: 600,
        updatedAt: 600,
      }),
      makeNativeThread({
        id: "t-pinned-excluded",
        cwd: "F:\\subwake",
        recencyAt: 5000,
      }),
    ];

    const grouped = groupCodexThreads(threads, {
      registeredProjects,
      pinnedThreadIds: ["t-pinned-excluded"],
      projectlessRoots,
    });

    assert.deepEqual(
      grouped.recent.map((t) => t.id),
      ["t-recency-newest", "t-updated-middle", "t-discovered", "t-created-only"]
    );

    assert.deepEqual(grouped.metaByThreadId["t-recency-newest"], {
      isProjectless: true,
      isPinned: false,
      projectGroupId: null,
      projectLabel: null,
    });
    assert.deepEqual(grouped.metaByThreadId["t-updated-middle"], {
      isProjectless: false,
      isPinned: false,
      projectGroupId: "project:proj-electron",
      projectLabel: "Electron App",
    });
    assert.deepEqual(grouped.metaByThreadId["t-discovered"], {
      isProjectless: false,
      isPinned: false,
      projectGroupId: "dir:e:/tools/cli-kit",
      projectLabel: "cli-kit",
    });
    assert.deepEqual(grouped.metaByThreadId["t-created-only"], {
      isProjectless: false,
      isPinned: false,
      projectGroupId: "project:proj-root",
      projectLabel: "Subwake Root",
    });

    // Empty registered project sorts after active projects
    assert.equal(grouped.projects[grouped.projects.length - 1].projectId, "proj-empty");
  });

  it("filters threads by query across name/preview/cwd/branch and hides unmatched empty project groups", () => {
    const threads = [
      makeNativeThread({
        id: "thr-sidebar",
        name: "Sidebar Polish",
        preview: "Refactor thread grouping",
        cwd: "F:\\subwake\\desktop\\electron-app",
        gitInfo: { sha: "abc", branch: "feat/sidebar-ux", originUrl: null },
        updatedAt: 400,
      }),
      makeNativeThread({
        id: "thr-rust",
        name: "Runtime Pool",
        preview: "Fix websocket retry",
        cwd: "F:\\subwake\\codex-rs",
        gitInfo: { sha: "def", branch: "fix/retry", originUrl: null },
        updatedAt: 300,
      }),
      makeNativeThread({
        id: "thr-scratch",
        name: "Quick SQL note",
        preview: "Draft schema migration",
        cwd: "F:\\CodexChats\\2026-11-24\\wo",
        updatedAt: 200,
      }),
    ];

    // Query matching thread branch keeps only the matching project and hides empty/unmatched projects
    const byBranch = groupCodexThreads(threads, {
      registeredProjects,
      projectlessRoots,
      query: "  SIDEBAR-UX  ",
    });
    assert.deepEqual(byBranch.recent.map((t) => t.id), ["thr-sidebar"]);
    assert.deepEqual(byBranch.projects.map((g) => g.projectId), ["proj-electron"]);
    assert.deepEqual(byBranch.projects[0].threads.map((t) => t.id), ["thr-sidebar"]);
    assert.equal(byBranch.projectless.length, 0);

    // Query matching a projectless thread hides all unmatched/empty project groups
    const byProjectless = groupCodexThreads(threads, {
      registeredProjects,
      projectlessRoots,
      query: "migration",
    });
    assert.deepEqual(byProjectless.recent.map((t) => t.id), ["thr-scratch"]);
    assert.deepEqual(byProjectless.projectless.map((t) => t.id), ["thr-scratch"]);
    assert.deepEqual(byProjectless.projects, []);

    // Query matching an empty registered project's label retains only that project
    const byEmptyLabel = groupCodexThreads(threads, {
      registeredProjects,
      projectlessRoots,
      query: "empty sandbox",
    });
    assert.deepEqual(byEmptyLabel.recent, []);
    assert.deepEqual(byEmptyLabel.projects.map((g) => g.projectId), ["proj-empty"]);
    assert.deepEqual(byEmptyLabel.projects[0].threads, []);
  });
});

describe("sent message visibility & monotonic timeline sync", () => {
  it("keeps an applied input visible even if messages fetch has not materialized message_seq yet", () => {
    const messages = [
      {
        seq: 10,
        chat_id: "c1",
        run_id: "r1",
        item: { type: "assistant", text: "Earlier reply", calls: [] },
        created_at: 1000,
      },
    ];
    const inputs = [
      {
        seq: 5,
        run_id: "r2",
        request_id: "req-missing-msg",
        item: { type: "user", text: "Just sent this", files: [] },
        user_authored: true,
        state: "applied",
        message_seq: 11,
        created_at: 2000,
      },
    ];

    const beforeCatchup = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages,
      inputs,
      filesById: new Map(),
    });
    assert.equal(beforeCatchup.length, 2);
    assert.equal(beforeCatchup[1].role, "user");
    assert.equal(beforeCatchup[1].text, "Just sent this");
    assert.equal(beforeCatchup[1].request_id, "req-missing-msg");
    assert.equal(beforeCatchup[1].id, "msg:11");

    // Once messages catches up with seq 11, it deduplicates to a single entry
    const afterCatchup = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [
        ...messages,
        {
          seq: 11,
          chat_id: "c1",
          run_id: "r2",
          item: { type: "user", text: "Just sent this", files: [] },
          created_at: 2001,
        },
      ],
      inputs,
      filesById: new Map(),
    });
    assert.equal(afterCatchup.length, 2);
    assert.equal(afterCatchup[1].id, "msg:11");
    assert.equal(afterCatchup[1].request_id, "req-missing-msg");
  });

  it("renders optimistic user messages immediately and deduplicates once confirmed", () => {
    const optimistic = [
      {
        request_id: "req-opt-1",
        chat_id: "c1",
        text: "Hello live",
        created_at: 3000,
      },
    ];

    const immediate = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [],
      inputs: [],
      optimisticMessages: optimistic,
      filesById: new Map(),
    });
    assert.equal(immediate.length, 1);
    assert.equal(immediate[0].id, "opt:req-opt-1");
    assert.equal(immediate[0].text, "Hello live");

    const withReceipt = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [],
      inputs: [
        {
          seq: 1,
          run_id: "r1",
          request_id: "req-opt-1",
          item: { type: "user", text: "Hello live", files: [] },
          user_authored: true,
          state: "pending",
          message_seq: null,
          created_at: 3010,
        },
      ],
      optimisticMessages: optimistic,
      filesById: new Map(),
    });
    assert.equal(withReceipt.length, 1);
    assert.equal(withReceipt[0].id, "input:1");
  });

  it("prevents stale out-of-order message/input responses from wiping newer sent entries", () => {
    const newerMessages = [
      { seq: 1, chat_id: "c1", run_id: "r1", item: { type: "user", text: "A", files: [] }, created_at: 100 },
      { seq: 2, chat_id: "c1", run_id: "r2", item: { type: "user", text: "B", files: [] }, created_at: 200 },
    ];
    const staleMessages = [newerMessages[0]];
    const mergedMessages = v1Adapters.mergeV1MessagesMonotonic(newerMessages, staleMessages);
    assert.deepEqual(mergedMessages.map((m) => m.seq), [1, 2]);

    const newerInputs = [
      { seq: 1, run_id: "r1", request_id: "req1", item: { type: "user", text: "A", files: [] }, user_authored: true, state: "applied", message_seq: 1, created_at: 100 },
      { seq: 2, run_id: "r2", request_id: "req2", item: { type: "user", text: "B", files: [] }, user_authored: true, state: "pending", message_seq: null, created_at: 200 },
    ];
    const staleInputs = [
      { ...newerInputs[0], state: "pending", message_seq: null },
    ];
    const mergedInputs = v1Adapters.mergeV1InputsMonotonic(newerInputs, staleInputs);
    assert.deepEqual(mergedInputs.map((i) => i.seq), [1, 2]);
    assert.equal(mergedInputs[0].message_seq, 1);
    assert.equal(mergedInputs[0].state, "applied");
  });

  it("keeps a settled streaming reply visible across run completion until its persisted message_seq arrives", () => {
    const baseMessages = [
      { seq: 10, chat_id: "c1", run_id: "r1", item: { type: "user", text: "Hi", files: [] }, created_at: 1000 },
    ];
    const settledDelta = {
      runId: "r1",
      chatId: "c1",
      step: 1,
      text: "Here is the complete answer.",
      updatedAt: 2000,
      settledMessageSeq: 11,
      settledAt: 2001,
    };
    const succeededRun = { id: "r1", state: "succeeded" };

    // Before syncChatTimeline delivers seq 11, the settled streaming delta stays visible as delivered
    const beforeSync = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: baseMessages,
      inputs: [],
      filesById: new Map(),
      streamingDelta: settledDelta,
      activeRun: succeededRun,
      supervisor: true,
    });
    assert.equal(beforeSync.length, 2);
    assert.equal(beforeSync[1].id, "stream:r1:1");
    assert.equal(beforeSync[1].text, "Here is the complete answer.");
    assert.equal(beforeSync[1].status, "delivered");
    assert.equal(beforeSync[1].streaming, false);

    // Once seq 11 arrives in messages, the streaming delta deduplicates cleanly without duplicates
    const afterSync = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [
        ...baseMessages,
        {
          seq: 11,
          chat_id: "c1",
          run_id: "r1",
          item: { type: "assistant", text: "Here is the complete answer.", calls: [] },
          created_at: 2002,
        },
      ],
      inputs: [],
      filesById: new Map(),
      streamingDelta: settledDelta,
      activeRun: succeededRun,
      supervisor: true,
    });
    assert.equal(afterSync.length, 2);
    assert.equal(afterSync[1].id, "msg:11");
    assert.equal(afterSync[1].text, "Here is the complete answer.");
  });

  it("renders live reasoning summary as an isolated streaming process block that clears on settlement", () => {
    const runningRun = { id: "r2", state: "running" };
    const thinking = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [],
      inputs: [],
      filesById: new Map(),
      streamingDelta: {
        runId: "r2",
        chatId: "c1",
        step: 1,
        text: "",
        reasoning: "Inspecting Cargo.toml and verifying dependencies",
        updatedAt: 3000,
      },
      activeRun: runningRun,
      supervisor: true,
    });
    assert.equal(thinking.length, 1);
    assert.equal(thinking[0].id, "reasoning:r2:1");
    assert.equal(thinking[0].role, "progress");
    assert.equal(thinking[0].status, "streaming");
    const thinkingBlocks = formatMod.groupConversationMessages(thinking);
    assert.equal(thinkingBlocks.length, 1);
    assert.equal(thinkingBlocks[0].kind, "process");
    assert.equal(thinkingBlocks[0].summary, "Inspecting Cargo.toml and verifying dependencies");

    // Once settled, the live reasoning block disappears while the settled reply remains visible
    const settled = v1Adapters.buildV1ConversationMessages({
      chatId: "c1",
      messages: [],
      inputs: [],
      filesById: new Map(),
      streamingDelta: {
        runId: "r2",
        chatId: "c1",
        step: 1,
        text: "All checks passed.",
        reasoning: "Inspecting Cargo.toml and verifying dependencies",
        updatedAt: 4000,
        settledMessageSeq: 20,
        settledAt: 4001,
      },
      activeRun: { id: "r2", state: "succeeded" },
      supervisor: true,
    });
    assert.equal(settled.length, 1);
    assert.equal(settled[0].id, "stream:r2:1");
    assert.equal(settled[0].text, "All checks passed.");
  });
});

describe("prism background customization settings", () => {
  it("uses unified Prism defaults with fluid style, dark tone, preset color mode, and balanced defaults", () => {
    const defaults = prismSettingsMod.DEFAULT_PRISM_SETTINGS;
    assert.equal(defaults.tone, "dark");
    assert.equal(defaults.effectStyle, "fluid");
    for (const tone of ["dark", "light"]) {
      const cfg = defaults[tone];
      assert.ok(cfg.flowSpeed > 0 && cfg.flowSpeed <= 60, `${tone} flowSpeed should default balanced`);
      assert.ok(cfg.mouseStrength > 0 && cfg.mouseStrength <= 60, `${tone} mouseStrength should default balanced`);
      assert.equal(cfg.colorMode, "preset");
      assert.equal(cfg.colors.length, 4);
      assert.equal(cfg.customColors.length, 4);
      assert.ok(prismSettingsMod.isDefaultPrismToneConfig(cfg, tone));
      assert.ok(prismSettingsMod.matchingPrismPresetId(cfg.colors, tone));
    }
  });

  it("sanitizes out-of-range values, malformed colors, standalone custom colorMode, and migrates legacy storage cleanly", () => {
    const cleaned = prismSettingsMod.sanitizePrismSettings(
      {
        effectStyle: "glow",
        prism: {
          flowSpeed: 180,
          mouseStrength: -10,
          colors: ["#abc", "not-a-color", "#112233", ""],
        },
        "prism-light": {
          flowSpeed: "bad",
          mouseStrength: 45.6,
          colorMode: "custom",
          colors: ["#ff00aa"],
          customColors: ["#123456", "#654321", "#abcdef", "#fedcba"],
        },
      },
      "prism-light"
    );
    assert.equal(cleaned.tone, "light");
    assert.equal(cleaned.effectStyle, "glow");
    assert.equal(cleaned.dark.flowSpeed, 100);
    assert.equal(cleaned.dark.mouseStrength, 0);
    assert.equal(cleaned.dark.colorMode, "custom");
    assert.equal(cleaned.dark.colors[0], "#aabbcc");
    assert.equal(cleaned.dark.colors[1], prismSettingsMod.DEFAULT_PRISM_SETTINGS.dark.colors[1]);
    assert.equal(cleaned.dark.colors[2], "#112233");
    assert.equal(cleaned.light.flowSpeed, prismSettingsMod.DEFAULT_PRISM_SETTINGS.light.flowSpeed);
    assert.equal(cleaned.light.mouseStrength, 46);
    assert.equal(cleaned.light.colorMode, "custom");
    assert.equal(cleaned.light.colors[0], "#ff00aa");
    assert.deepEqual(cleaned.light.customColors, ["#123456", "#654321", "#abcdef", "#fedcba"]);
    assert.deepEqual(prismSettingsMod.hexToRgb255("#ff00aa"), [255, 0, 170]);
    assert.equal(prismSettingsMod.getActivePrismToneConfig(cleaned), cleaned.light);
    assert.equal(prismSettingsMod.isDefaultPrismToneConfig(cleaned.light, "light"), false);
  });
});

it("keeps older distinct messages from the same request searchable", async () => {
  const { olderConversationBlocks, indexChatMatches } = await loadTsModule("src/lib/chatSearch.ts");
  const pair = ["early", "late"].map((id) => ({
    id, session_id: "chat", request_id: "same", role:"assistant", phase:"final_answer", text:id,
  }));
  const older = olderConversationBlocks(pair,[pair[1]]);
  assert.deepEqual([...indexChatMatches([older], "early").ids], ["early"]);
  assert.deepEqual([...indexChatMatches([older], "late").ids], []);
});

it("formats live model retry status with attempt/max progress in zh-CN and en-US", () => {
  const mkT = (dict) => (key, vars = {}) => {
    const parts = key.split(".");
    let cur = dict;
    for (const p of parts) cur = cur?.[p];
    let str = typeof cur === "string" ? cur : key;
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{{${k}}}`, String(v));
    }
    return str;
  };
  const tZh = mkT(zhMod.zhCN);
  const tEn = mkT(enMod.enUS);
  const session = { id: "c1", status: "model", paused: false, error: null };
  const stateWithMax = {
    runtime: "running",
    inbox: [],
    requests: [],
    activity: { retrying: true, retries: 2, retry_max_attempts: 7 },
  };
  assert.equal(
    formatMod.computeReplyActivity(stateWithMax, session, Date.now(), tZh),
    "正在重试模型请求（第 2/7 次）"
  );
  assert.equal(
    formatMod.computeReplyActivity(stateWithMax, session, Date.now(), tEn),
    "Retrying model request (2/7)"
  );
  const stateWithoutMax = {
    runtime: "running",
    inbox: [],
    requests: [],
    activity: { retrying: true, retries: 3 },
  };
  assert.equal(
    formatMod.computeReplyActivity(stateWithoutMax, session, Date.now(), tZh),
    "正在重试模型请求（第 3 次）"
  );
  for (const [extra, expected] of [
    [{ context_stage: "restoring" }, "正在恢复会话上下文"],
    [{ context_stage: "compacting" }, "正在压缩上下文（第 2 次）"],
    [{ retry_error: "model request timed out waiting for HTTP response headers" }, "等待模型响应头超时，正在重试（第 2/7 次）"],
    [{ retry_error: "stream ended before completion" }, "流式响应中断，正在重试（第 2/7 次）"],
  ]) {
    const activity = { ...stateWithMax.activity, ...extra };
    assert.equal(formatMod.computeReplyActivity({ ...stateWithMax, activity }, session, Date.now(), tZh), expected);
  }
});
