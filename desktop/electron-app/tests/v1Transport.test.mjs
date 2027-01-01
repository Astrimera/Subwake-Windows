import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import vm from "node:vm";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const client = require(path.join(appRoot, "electron", "coordinatorClient.cjs"));

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        close: () =>
          new Promise((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe("v1 connection-v1.json validation", () => {
  it("parses valid connection-v1.json and rejects invalid/unsafe entries", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-v1-conn-"));
    try {
      const write = (obj) =>
        fs.writeFileSync(
          path.join(tmp, "connection-v1.json"),
          JSON.stringify(obj),
          "utf8"
        );

      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v1",
        token: "secret-bearer-token-01",
        pid: 4321,
      });
      const valid = await client.readV1Connection(tmp);
      assert.equal(valid.apiVersion, 1);
      assert.equal(valid.baseUrl, "http://127.0.0.1:47123/api/v1");
      assert.equal(valid.origin, "http://127.0.0.1:47123");
      assert.equal(valid.port, 47123);
      assert.equal(valid.basePath, "/api/v1");
      assert.equal(valid.token, "secret-bearer-token-01");
      assert.equal(valid.pid, 4321);

      // Trailing slash in base_url is stripped cleanly
      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v1/",
        token: "tok",
        pid: 100,
      });
      const trailing = await client.readV1Connection(tmp);
      assert.equal(trailing.basePath, "/api/v1");
      assert.equal(trailing.baseUrl, "http://127.0.0.1:47123/api/v1");

      // Reject non-v1 api_version
      write({
        api_version: 2,
        base_url: "http://127.0.0.1:47123/api/v1",
        token: "tok",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject non-loopback host
      write({
        api_version: 1,
        base_url: "http://evil.example:47123/api/v1",
        token: "tok",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject https scheme or wrong base_url path
      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v2",
        token: "tok",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject embedded userinfo
      write({
        api_version: 1,
        base_url: "http://user:pass@127.0.0.1:47123/api/v1",
        token: "tok",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject query / fragment in base_url
      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v1?x=1",
        token: "tok",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject missing/empty token
      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v1",
        token: "   ",
        pid: 100,
      });
      await assert.rejects(() => client.readV1Connection(tmp));

      // Reject invalid pid
      write({
        api_version: 1,
        base_url: "http://127.0.0.1:47123/api/v1",
        token: "tok",
        pid: "not-a-pid",
      });
      await assert.rejects(() => client.readV1Connection(tmp));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("v1 route allowlist validation", () => {
  it("allows every documented /api/v1 route and method", () => {
    const allowedCases = [
      ["GET", "/health"],
      ["GET", "/capabilities"],
      ["GET", "/state"],
      ["GET", "/permissions"],
      ["PATCH", "/permissions"],
      ["GET", "/permissions/reviews"],
      ["GET", "/agent-architecture"],
      ["PUT", "/agent-architecture"],
      ["GET", "/cache-guard-settings"],
      ["PUT", "/cache-guard-settings"],
      ["GET", "/coordinator-profile"],
      ["PUT", "/coordinator-profile"],
      ["GET", "/events?after=42"],
      ["POST", "/admin/shutdown"],
      ["GET", "/projects"],
      ["GET", "/project-goals"],
      ["POST", "/project-goals"],
      ["GET", "/project-goals/goal_1"],
      ["POST", "/projects"],
      ["DELETE", "/projects/proj_1"],
      ["GET", "/projects/proj_1/context?directory=src"],
      ["GET", "/chats?archived=true&limit=50"],
      ["GET", "/chats?mode=quick&limit=100"],
      ["GET", "/chats?mode=workspace&limit=100"],
      ["POST", "/chats"],
      ["GET", "/chats/top"],
      ["PATCH", "/chats/chat_1"],
      ["GET", "/chats/chat_1/messages?before=10&limit=50"],
      ["POST", "/chats/chat_1/messages/delete"],
      ["GET", "/chats/chat_1/messages/undo"],
      ["POST", "/chats/chat_1/messages/undo"],
      ["GET", "/chats/chat_1/inputs?limit=50"],
      ["GET", "/chats/chat_1/runs"],
      ["POST", "/chats/chat_1/runs"],
      ["GET", "/chats/chat_1/summary"],
      ["POST", "/chats/chat_1/summary"],
      ["POST", "/chats/chat_1/tasks"],
      ["GET", "/chats/chat_1/files?limit=20"],
      ["POST", "/chats/chat_1/files"],
      ["POST", "/chats/chat_1/workspace-file"],
      ["GET", "/runs/run_1"],
      ["POST", "/runs/run_1/steer"],
      ["PATCH", "/runs/run_1/model"],
      ["POST", "/runs/run_1/cancel"],
      ["GET", "/runs/run_1/recovery"],
      ["POST", "/runs/run_1/recovery"],
      ["GET", "/tasks?state=open"],
      ["GET", "/tasks/task_1"],
      ["POST", "/tasks/task_1/continue"],
      ["POST", "/tasks/task_1/follow-up"],
      ["POST", "/tasks/task_1/review"],
      ["GET", "/tasks/task_1/findings"],
      ["GET", "/tasks/task_1/reports?limit=50&before=91"],
      ["GET", "/approvals?pending_only=true"],
      ["POST", "/approvals/app_1/resolve"],
      ["GET", "/models"],
      ["POST", "/models"],
      ["PUT", "/models/mod_1"],
      ["DELETE", "/models/mod_1"],
      ["POST", "/models/mod_1/probe"],
      ["GET", "/models/mod_1/capabilities"],
      ["PUT", "/models/mod_1/capabilities"],
      ["POST", "/models/mod_1/capabilities/probe"],
      ["GET", "/model-services"],
      ["POST", "/model-services"],
      ["PUT", "/model-services/svc_1"],
      ["DELETE", "/model-services/svc_1"],
      ["GET", "/model-services/svc_1/discover"],
      ["POST", "/model-services/svc_1/models"],
      ["GET", "/responsibilities"],
      ["GET", "/commitments?filter=active&limit=50&offset=0"],
      ["POST", "/commitments"],
      ["GET", "/commitments/c1"],
      ["POST", "/commitments/c1/actions"],
      ["GET", "/commitment-deliveries?after=0&limit=100&unread_only=true"],
      ["POST", "/commitment-deliveries/c1/2/ack"],
      ["POST", "/commitment-deliveries/c1/2/claim-popup"],
      ["GET", "/responsibilities/keep-alive"],
      ["POST", "/responsibilities"],
      ["PUT", "/responsibilities/resp1"],
      ["DELETE", "/responsibilities/resp1"],
      ["POST", "/responsibilities/resp1/runs"],
      ["POST", "/responsibilities/resp1/trial"],
      ["POST", "/responsibilities/resp1/probe-decision"],
      ["POST", "/responsibilities/resp1/webhook-secret"],
      ["POST", "/responsibilities/resp1/runs/1/replay"],
      ["POST", "/responsibilities/resp1/notes"],
      ["POST", "/responsibilities/resp1/skill"],
      ["GET", "/wakeups?limit=120"],
      ["GET", "/notices?unread_only=true"],
      ["POST", "/notices/n1/ack"],
      ["GET", "/im-channels"],
      ["POST", "/im-channels"],
      ["PUT", "/im-channels/ch1"],
      ["DELETE", "/im-channels/ch1"],
      ["POST", "/im-channels/ch1/test"],
      ["GET", "/acp-workers"],
      ["POST", "/acp-workers"],
      ["POST", "/acp-workers/sync-detected"],
      ["PUT", "/acp-workers/w1"],
      ["DELETE", "/acp-workers/w1"],
      ["POST", "/acp-workers/w1/run"],
      ["POST", "/acp-workers/w1/probe"],
      ["GET", "/work-memories"],
      ["POST", "/work-memories"],
      ["PUT", "/work-memories/note1"],
      ["DELETE", "/work-memories/note1"],
      ["GET", "/memory/episodes?chat_id=top&limit=60"],
      ["PATCH", "/memory/episodes/ep1"],
      ["DELETE", "/memory/episodes/ep1"],
      ["GET", "/memory/dream-settings"],
      ["PUT", "/memory/dream-settings"],
      ["POST", "/memory/consolidate"],
      ["POST", "/memory/reconcile"],
      ["GET", "/model-preferences"],
      ["PUT", "/model-preferences"],
      ["PUT", "/model-preferences/default"],
      ["GET", "/intensity-settings"],
      ["PUT", "/intensity-settings"],
      ["GET", "/orchestration-settings"],
      ["PUT", "/orchestration-settings"],
      ["GET", "/summary-settings"],
      ["PUT", "/summary-settings"],
      ["GET", "/extensions"],
      ["GET", "/extensions/computer-use-ultra/session"],
      ["POST", "/extensions/computer-use-ultra/session"],
      ["GET", "/extensions/computer-use-ultra/windows"],
      ["POST", "/extensions/computer-use-ultra/preview"],
      ["GET", "/extensions/qq-bridge/status"],
      ["GET", "/extensions/qq-bridge/groups"],
      ["PUT", "/extensions/qq-bridge/groups"],
      ["GET", "/extensions/qq-bridge/groups/0123456789abcdef0123456789abcdef"],
      ["DELETE", "/extensions/qq-bridge/groups/0123456789abcdef0123456789abcdef"],
      ["PUT", "/extensions/qq-bridge/config"],
      ["POST", "/extensions/qq-bridge/control"],
      ["POST", "/extensions/qq-bridge/import"],
      ["GET", "/extensions/qq-bridge/bindings"],
      ["PUT", "/extensions/qq-bridge/bindings"],
      ["DELETE", "/extensions/qq-bridge/bindings/200000008"],
      ["POST", "/extensions/skills"],
      ["POST", "/extensions/skills/import"],
      ["POST", "/extensions/plugins"],
      ["POST", "/extensions/mcp_servers"],
      ["POST", "/extensions/mcp_servers/import"],
      ["POST", "/extensions/mcp_servers/mcp_1/probe"],
      ["GET", "/extensions/mcp_servers/mcp_1/oauth"],
      ["DELETE", "/extensions/mcp_servers/mcp_1/oauth"],
      ["POST", "/extensions/mcp_servers/mcp_1/oauth/start"],
      ["DELETE", "/extensions/skills/sk_1"],
      ["DELETE", "/extensions/plugins/pl_1"],
      ["DELETE", "/extensions/mcp_servers/mcp_1"],
      ["GET", "/roles"],
      ["POST", "/roles/import"],
      ["POST", "/roles/validate"],
      ["DELETE", "/roles/role_1"],
      ["POST", "/imports/legacy"],
      ["POST", "/imports/chats"],
      ["GET", "/auth/chatgpt"],
      ["DELETE", "/auth/chatgpt"],
      ["POST", "/auth/chatgpt/login/start"],
      ["POST", "/auth/chatgpt/login/cancel"],
      ["POST", "/auth/chatgpt/models/sync"],
      ["GET", "/files/file_1"],
      ["GET", "/files/file_1/content"],
      ["GET", "/files/file_1/svg?revision=rev1"],
      ["PUT", "/files/file_1/svg"],
    ];

    for (const [method, routePath] of allowedCases) {
      const validated = client.validateV1Route(method, routePath);
      assert.equal(validated.method, method);
    }
  });

  it("rejects unknown routes, disallowed methods, and path traversal", () => {
    const rejectedCases = [
      ["GET", "/unknown/route"],
      ["GET", "/api/v1/health"],
      ["DELETE", "/health"],
      ["POST", "/cache-guard-settings"],
      ["PATCH", "/cache-guard-settings"],
      ["DELETE", "/cache-guard-settings"],
      ["GET", "/cache-guard-settings/extra"],
      ["POST", "/model-preferences"],
      ["POST", "/model-preferences/default"],
      ["GET", "/model-preferences/default"],
      ["PUT", "/model-preferences/default/extra"],
      ["DELETE", "/commitments/c1"],
      ["DELETE", "/project-goals"],
      ["POST", "/project-goals/goal_1"],
      ["GET", "/project-goals/g1/private"],
      ["GET", "/commitments/c1/actions"],
      ["POST", "/commitment-deliveries"],
      ["POST", "/commitment-deliveries/c1/ack"],
      ["POST", "/commitment-deliveries/c1/-1/ack"],
      ["GET", "/commitment-deliveries/c1/2/claim-popup"],
      ["GET", "/admin/shutdown"],
      ["GET", "/chats/chat_1/messages/delete"],
      ["DELETE", "/chats/chat_1/messages/undo"],
      ["DELETE", "/extensions/unknown_kind/id1"],
      ["GET", "/chats/../health"],
      ["GET", "/chats/%2e%2e/health"],
      ["GET", "/chats/a\\b"],
      ["GET", "//evil.example/health"],
      ["GET", "http://127.0.0.1/health"],
      ["TRACE", "/health"],
      ["GET", "/files/id1#frag"],
    ];

    for (const [method, routePath] of rejectedCases) {
      assert.throws(
        () => client.validateV1Route(method, routePath),
        `Expected ${method} ${routePath} to be rejected`
      );
    }
  });
});

describe("local reminder transport", () => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        export { v1Api, v1Call } from "./v1Client";
        export { buildV1ConversationMessages, readCommitmentCard } from "./v1Adapters";
      `,
      resolveDir: path.join(appRoot, "src", "lib"),
    },
    bundle: true, write: false, format: "esm", platform: "node", target: "node20",
  });
  const renderer = import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const ref = { cid: "c1", bound_rev: 2, change_seq: 4 };

  it("preserves the viewed card on submit and steer, and surfaces a stale write across IPC", async () => {
    const { v1Api, v1Call } = await renderer;
    const received = [];
    const srv = await startLoopbackServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      received.push({ url: req.url, body: JSON.parse(raw) });
      if (req.url === "/api/v1/commitments/c1/actions") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "conflict", message: "Reminder changed" } }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "run1" }));
      }
    });
    const previousWindow = globalThis.window;
    const endpoint = { basePath: "/api/v1", port: srv.port, token: "fixture" };
    globalThis.window = { subwake: {
      v1Request: (method, url, body) => client.v1Request(method, url, body, { endpoint }),
    } };
    try {
      const input = { text: "晚一点", files: [], commitment_ref: ref };
      await v1Api.submitRun("top", { request_id: "one", input });
      await v1Api.steerRun("run1", "two", input);
      assert.deepEqual(received.map((r) => r.url), ["/api/v1/chats/top/runs", "/api/v1/runs/run1/steer"]);
      assert.deepEqual(received.map((r) => r.body.input), [input, input]);
      await assert.rejects(() => v1Call("POST", "/commitments/c1/actions", {
        request_id: "change", expected_rev: 1, expected_change_seq: 1, action: "stop",
      }), { message: /HTTP 409/, statusCode: 409, code: "conflict" });
      assert.equal(received.length, 3);
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      await srv.close();
    }
  });

  it("renders only confirmed reminder mutations on the coordinator timeline", async () => {
    const { buildV1ConversationMessages, readCommitmentCard } = await renderer;
    const card = {
      id: "c1", kind: "reminder", title: "看差异", state: "waiting",
      rev: 2, change_seq: 4, due_at: 1800000000000, muted: false,
    };
    const edit = { ok: true, action: "reschedule", commitment: card };
    assert.deepEqual(readCommitmentCard(edit), card);
    assert.equal(readCommitmentCard({ ...edit, commitment: { ...card, rev: null } }), null);
    assert.equal(readCommitmentCard({ ...edit, commitment: { ...card, due_at: NaN } }), null);
    const rows = [edit, { ...edit, ok: false }, { ...edit, action: "list" }, { ...edit, action: "get" }];
    const messages = rows.map((output, i) => ({
      seq: i + 1, chat_id: "top", run_id: "r", created_at: i,
      item: { type: "tool", name: "manage_commitment", call_id: "c" + i, output },
    }));
    const params = { chatId: "top", messages, filesById: new Map(), inputs: [], supervisor: true };
    const result = buildV1ConversationMessages(params);
    assert.equal(result.length, 1);
    assert.equal(result[0].role, "assistant");
    assert.equal(result[0].text, card.title);
    assert.equal(result[0].tool_name, "manage_commitment");
    assert.deepEqual(result[0].tool_output, edit);
    assert.equal(buildV1ConversationMessages({ ...params, chatId: "another" }).length, 0);
  });

  it("elevates work changes without elevating lookups, verification calls or unrecognized kinds", async () => {
    const { readCommitmentCard } = await renderer;
    const commitment = {
      id: "w1", kind: "work", title: "核对产物", state: "active",
      rev: 2, change_seq: 4, due_at: 0, muted: false, criteria_mode: "verified",
    };
    const edit = { ok: true, action: "revise", commitment };
    assert.deepEqual(readCommitmentCard(edit), commitment);
    for (const action of ["list", "get", "verify", "snooze", "accept"]) {
      assert.equal(readCommitmentCard({ ...edit, action }), null);
    }
    assert.equal(readCommitmentCard({ ...edit, commitment: { ...commitment, kind: "other" } }), null);
    assert.equal(readCommitmentCard({ ...edit, commitment: { ...commitment, state: "posted" } }), null);
    assert.equal(readCommitmentCard({ ...edit, ok: false }), null);
  });
});

describe("v1 SSE parser", () => {
  it("handles split chunks, CRLF boundaries, comments, id, event, and multi-line data", () => {
    const state = client.createSseParserState();

    // Comment keepalive + partial event across chunks with split \r\n
    let events = client.parseSseChunk(state, ":keepalive\r\n: another comment\n");
    assert.equal(events.length, 0);

    events = client.parseSseChunk(state, "id: 42\r");
    assert.equal(events.length, 0);

    events = client.parseSseChunk(
      state,
      '\nevent: subwake\r\ndata: {"seq":42,"kind":"model.delta",\r\ndata: "text":"hi"}\r\n\r\n'
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "42");
    assert.equal(events[0].event, "subwake");
    assert.equal(
      events[0].data,
      '{"seq":42,"kind":"model.delta",\n"text":"hi"}'
    );

    // Split in the middle of a subwake_error event
    events = client.parseSseChunk(state, "event: subwake_error\ndata: {\"err");
    assert.equal(events.length, 0);
    events = client.parseSseChunk(state, 'or":"stream lost"}\n\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "subwake_error");
    assert.equal(events[0].data, '{"error":"stream lost"}');
  });
});

it("only rechecks a launcher backend after its connected process actually exits", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-v1-launcher-"));
  const seen = new EventEmitter();
  let alive = true;
  let healthChecks = 0;
  const srv = await startLoopbackServer((req, res) => {
    if (req.url === "/api/v1/health") {
      healthChecks++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"status":"ready","api_version":1}');
    } else {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": heartbeat\n\n");
      seen.emit("request", res);
    }
  });
  const signal = AbortSignal.timeout(5000);
  const next = event => once(seen, event, { signal });
  const script = path.join(appRoot, "electron", "coordinatorClient.cjs");
  const mod = { exports: {} };
  try {
    fs.writeFileSync(path.join(tmp, "connection-v1.json"), JSON.stringify({
      api_version: 1, base_url: "http://127.0.0.1:" + srv.port + "/api/v1",
      token: "local-test-launcher-session", pid: 1234,
    }));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    vm.runInNewContext(fs.readFileSync(script, "utf8"), {
      module: mod, __dirname: path.dirname(script), URL, Buffer, setTimeout, clearTimeout,
      process: { env: { SUBWAKE_DATA_DIR: tmp } },
      require: name => {
        if (name === "./backendQuit.cjs") return { isProcessRunning: () => alive };
        if (name === "node:child_process") return { spawn: () => assert.fail("unexpected spawn") };
        return require(name);
      },
    });
    const app = mod.exports;
    assert.equal((await app.ensureBackend()).ok, true);
    const first = next("request");
    app.startEventStream({ onStatus: status => seen.emit(status.state) });
    const [res] = await first;
    const transient = next("reconnecting");
    res.end();
    await transient;
    const second = next("request");
    t.mock.timers.tick(1100);
    const [again] = await second;
    assert.equal(healthChecks, 1);
    alive = false;
    const lost = next("reconnecting");
    again.end();
    await lost;
    const resync = next("resync");
    t.mock.timers.tick(1100);
    await resync;
    assert.equal(healthChecks, 2);
  } finally {
    mod.exports.stopEventStream?.();
    t.mock.timers.reset();
    srv.server.closeAllConnections();
    await srv.close();
    // On Windows the previous connection file may still be delete-pending.
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

it("reconnects v1 events when headers or stream data stall and resumes from the cursor", async (t) => {
  const observed = new EventEmitter();
  const srv = await startLoopbackServer((req, res) => {
    observed.emit("request", req, res);
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-v1-sse-"));
  const stopWaiting = new AbortController();
  const watchdog = setTimeout(() => stopWaiting.abort(), 5000);
  const next = (event) => once(observed, event, { signal: stopWaiting.signal });
  const statuses = [];

  try {
    fs.writeFileSync(
      path.join(tmp, "connection-v1.json"),
      JSON.stringify({
        api_version: 1,
        base_url: "http://127.0.0.1:" + srv.port + "/api/v1",
        token: "test-v1-event-recovery",
        pid: process.pid,
      })
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = next("request");
    client.startEventStream({
      afterSeq: 5,
      dataDir: tmp,
      onStatus: (status) => {
        statuses.push(status.state);
        observed.emit(status.state, status);
      },
      onEvent: (event) => observed.emit("subwake-event", event),
    });
    const [firstRequest] = await first;
    assert.equal(firstRequest.url, "/api/v1/events?after=5");

    const headerTimeout = next("reconnecting");
    t.mock.timers.tick(10000);
    assert.match((await headerTimeout)[0].error, /response headers/i);

    const second = next("request");
    t.mock.timers.tick(500);
    const [secondRequest, secondResponse] = await second;
    assert.equal(secondRequest.headers["last-event-id"], "5");
    const connected = next("connected");
    secondResponse.writeHead(200, { "Content-Type": "text/event-stream" });
    secondResponse.flushHeaders();
    await connected;

    t.mock.timers.tick(30000);
    const event = next("subwake-event");
    secondResponse.write(':keepalive\n\nid: 7\nevent: subwake\ndata: {"seq":7}\n\n');
    assert.equal((await event)[0].seq, 7);
    t.mock.timers.tick(20000);
    assert.equal(statuses.filter((state) => state === "reconnecting").length, 1);

    const idleTimeout = next("reconnecting");
    t.mock.timers.tick(25000);
    const [status] = await idleTimeout;
    assert.match(status.error, /idle/i);
    assert.equal(status.cursor, 7);

    const third = next("request");
    t.mock.timers.tick(500);
    const [thirdRequest] = await third;
    assert.equal(thirdRequest.url, "/api/v1/events?after=7");
    assert.equal(thirdRequest.headers["last-event-id"], "7");
  } finally {
    client.stopEventStream();
    t.mock.timers.reset();
    clearTimeout(watchdog);
    srv.server.closeAllConnections();
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

describe("v1 HTTP transport against mock loopback server", () => {
  it("allows long injection text without exempting ordinary message or settings data", async () => {
    const srv = await startLoopbackServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(Buffer.concat(chunks));
    });
    const endpoint = { basePath: "/api/v1", port: srv.port, token: "fixture" };
    const send = (method, path, body) => client.v1Request(method, path, body, { endpoint });
    const text = '文"\n'.repeat(320_000) + "完整末尾";
    const settings = { prompt_injection: { content: text } };
    const input = { text: "short", injected_prefix: text };
    try {
      for (const [method, path, body] of [
        ["PUT", "/prompt-injection", { content: text }],
        ["PUT", "/prompt-injection", { presets: [{ name: "test", content: text }] }],
        ["PUT", "/intensity-settings", { model_prompt_overrides: { strong: text } }],
        ["PUT", "/orchestration-settings", { role_rules: { lead: text } }],
        ["POST", "/chats", { settings }],
        ["PATCH", "/chats/c1", { settings }],
        ["POST", "/chats/c1/runs", { input }],
        ["POST", "/runs/r1/steer", { input }],
      ]) {
        assert.deepEqual(await send(method, path, body), body);
      }
      await assert.rejects(send("POST", "/chats/c1/runs", { input: { ...input, text } }), /maximum allowed size/);
      await assert.rejects(send("PUT", "/prompt-injection", { presets: [{ name: text }] }), /maximum allowed size/);
      await assert.rejects(send("POST", "/projects", { content: text }), /maximum allowed size/);
    } finally {
      await srv.close();
    }
  });

  it("sends Bearer auth, never sends Origin, parses structured errors, and fetches binary content", async () => {
    const expectedToken = "test-v1-token-abcdef";
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    let observedOriginHeaders = 0;

    const srv = await startLoopbackServer((req, res) => {
      if (req.headers.origin !== undefined) {
        observedOriginHeaders += 1;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "Origin forbidden" } }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "Bad token" } }));
        return;
      }

      if (req.method === "GET" && req.url === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ready",
            backend: "subwake",
            api_version: 1,
            version: "0.2.0",
          })
        );
        return;
      }

      if (req.method === "GET" && req.url === "/api/v1/capabilities") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "not_found", message: "API route not found" },
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/api/v1/projects") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { code: "conflict", message: "Project root conflict" },
          })
        );
        return;
      }

      if (req.method === "GET" && req.url === "/api/v1/files/f_img/content") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(binaryPayload);
        return;
      }

      if (req.method === "GET" && req.url?.startsWith("/api/v1/events")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(": keepalive\n\n");
        res.write(
          'id: 7\nevent: subwake\ndata: {"seq":7,"kind":"chat.updated","chat_id":"top","run_id":null,"task_id":null,"data":{},"created_at":1730000000000}\n\n'
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Missing" } }));
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-v1-srv-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "connection-v1.json"),
        JSON.stringify({
          api_version: 1,
          base_url: `http://127.0.0.1:${srv.port}/api/v1`,
          token: expectedToken,
          pid: process.pid,
        }),
        "utf8"
      );

      // 1. Health & v1Request
      const health = await client.v1Request("GET", "/health", undefined, {
        dataDir: tmp,
      });
      assert.equal(health.status, "ready");
      assert.equal(health.api_version, 1);

      // 2. Structured error parsing
      await assert.rejects(
        () =>
          client.v1Request(
            "POST",
            "/projects",
            { title: "Demo", root: "C:\\demo" },
            { dataDir: tmp }
          ),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, "conflict");
          assert.equal(err.message, "Project root conflict");
          return true;
        }
      );

      // 3. Capabilities 404 fallback per HANDOFF.md Compat #1
      const caps = await client.getBackendCapabilities(true, { dataDir: tmp });
      assert.deepEqual(caps, {
        api_version: 1,
        features: [],
        mcp_versions: [],
      });

      // 4. Binary file download
      const bin = await client.v1RequestBinary("/files/f_img/content", {
        dataDir: tmp,
      });
      assert.equal(bin.statusCode, 200);
      assert.equal(bin.contentType, "image/png");
      assert.deepEqual(bin.buffer, binaryPayload);

      // 5. SSE stream receives subwake event & never sends Origin
      const receivedEvents = [];
      const statuses = [];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client.stopEventStream();
          reject(new Error("Timed out waiting for SSE event"));
        }, 4000);
        client.startEventStream({
          afterSeq: 5,
          dataDir: tmp,
          onStatus: (st) => statuses.push(st),
          onEvent: (ev) => {
            receivedEvents.push(ev);
            clearTimeout(timer);
            client.stopEventStream();
            resolve();
          },
        });
      });

      assert.equal(receivedEvents.length, 1);
      assert.equal(receivedEvents[0].seq, 7);
      assert.equal(receivedEvents[0].kind, "chat.updated");
      assert.ok(statuses.some((s) => s.state === "connected"));
      assert.equal(observedOriginHeaders, 0);
    } finally {
      client.stopEventStream();
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves v0.3.0 capabilities fields including schema_version and import_formats", async () => {
    const expectedToken = "test-v1-token-v030";
    const srv = await startLoopbackServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "Bad token" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/v1/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            api_version: 1,
            backend_version: "0.3.0",
            schema_version: 4,
            features: [
              "quick_chat",
              "harness_chat_import",
              "skill_package_import",
              "mcp_config_import",
              "mcp_oauth",
            ],
            import_formats: {
              chats: [
                "portable_json",
                "codex_jsonl",
                "claude_jsonl",
                "opencode_json",
                "gemini_session",
              ],
              mcp: [
                "mcp_json",
                "codex_toml",
                "opencode_jsonc",
                "gemini_settings",
              ],
            },
            mcp_versions: ["2025-06-18", "2025-03-26"],
          })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Missing" } }));
    });

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-v1-caps-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "connection-v1.json"),
        JSON.stringify({
          api_version: 1,
          base_url: `http://127.0.0.1:${srv.port}/api/v1`,
          token: expectedToken,
          pid: process.pid,
        }),
        "utf8"
      );

      const caps = await client.getBackendCapabilities(true, { dataDir: tmp });
      assert.equal(caps.api_version, 1);
      assert.equal(caps.backend_version, "0.3.0");
      assert.equal(caps.schema_version, 4);
      assert.deepEqual(caps.features, [
        "quick_chat",
        "harness_chat_import",
        "skill_package_import",
        "mcp_config_import",
        "mcp_oauth",
      ]);
      assert.deepEqual(caps.import_formats, {
        chats: [
          "portable_json",
          "codex_jsonl",
          "claude_jsonl",
          "opencode_json",
          "gemini_session",
        ],
        mcp: [
          "mcp_json",
          "codex_toml",
          "opencode_jsonc",
          "gemini_settings",
        ],
      });
      assert.deepEqual(caps.mcp_versions, ["2025-06-18", "2025-03-26"]);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("main.cjs and preload.cjs v1 IPC contract", () => {
  it("registers all required subwake:v1-* IPC handlers guarded by assertTrustedSender", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );

    const requiredChannels = [
      "subwake:v1-request",
      "subwake:v1-capabilities",
      "subwake:v1-file-content",
      "subwake:v1-open-file",
      "subwake:v1-upload-local-file",
      "subwake:v1-stream-start",
      "subwake:v1-stream-stop",
      "subwake:v1-mcp-oauth-start",
      "subwake:v1-chatgpt-login-start",
      "subwake:pick-single-file",
    ];

    for (const channel of requiredChannels) {
      const escaped = channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `ipcMain\\.handle\\(\\s*"${escaped}"[\\s\\S]{0,160}assertTrustedSender\\(event\\)`
      );
      assert.match(
        mainSource,
        re,
        `Missing trusted IPC handler for ${channel}`
      );
    }

    assert.match(mainSource, /stopEventStream\(\)/);
    assert.match(mainSource, /label: labels\.quitAndStop,[\s\S]{0,110}quitFromTray = true;[\s\S]{0,70}app\.quit\(\)/);
    assert.match(mainSource, /quitFromTray \? \{ cancelAgents: true \} : \{ preserveResponsibilities: true \}/);
    assert.match(mainSource, /shutdownBackend\(options\)/);
  });

  it("exposes all matching v1 bridge methods in preload.cjs", () => {
    const preloadSource = fs.readFileSync(
      path.join(appRoot, "electron", "preload.cjs"),
      "utf8"
    );

    const requiredMethods = [
      "v1Request(",
      "v1Capabilities(",
      "v1FileContent(",
      "v1OpenFile(",
      "v1UploadLocalFile(",
      "v1StreamStart(",
      "v1StreamStop(",
      "onV1Event(",
      "onV1StreamStatus(",
      "v1StartMcpOAuth(",
      "v1StartChatgptLogin(",
      "pickSingleFile(",
    ];

    for (const methodSig of requiredMethods) {
      assert.ok(
        preloadSource.includes(methodSig),
        `preload.cjs missing bridge method ${methodSig}`
      );
    }
  });

  it("allows credentials and multi-account ChatGPT v1 routes", () => {
    for (const path of ["/auth/chatgpt/import-codex", "/auth/chatgpt/quota", "/auth/chatgpt/accounts/acc-1/quota"]) {
      assert.throws(() => client.validateV1Route("POST", path));
    }
    const allowed = [
      ["GET", "/credentials"],
      ["POST", "/credentials"],
      ["PUT", "/credentials/cred-1"],
      ["DELETE", "/credentials/cred-1"],
      ["POST", "/auth/chatgpt/accounts/acc-1/activate"],
      ["POST", "/auth/chatgpt/accounts/acc-1/resume"],
      ["DELETE", "/auth/chatgpt/accounts/acc-1"],
    ];
    for (const [method, routePath] of allowed) {
      const parsed = client.validateV1Route(method, routePath);
      assert.equal(parsed.pathname, routePath);
    }
  });

  it("keeps the model form stable across catalog updates and routes usage to ChatGPT", () => {
    const modalSource = fs.readFileSync(
      path.join(appRoot, "src", "components", "ModelsModal.tsx"),
      "utf8"
    );
    const resetBlock = modalSource.match(
      /setAdding\(Boolean\(initialAdding\) && !targetEditId\);[\s\S]{0,1600}\},\s*\[([^\]]+)\]\);/
    );
    assert.ok(resetBlock, "Expected ModelsModal open/reset effect");
    assert.ok(
      !resetBlock[1].includes("v1Models"),
      `ModelsModal reset effect must not depend on v1Models: [${resetBlock[1]}]`
    );

    const cardSource = fs.readFileSync(
      path.join(appRoot, "src", "components", "ChatgptSubscriptionCard.tsx"),
      "utf8"
    );
    assert.match(cardSource, /evt\.kind === "auth\.chatgpt_changed"/);
    assert.match(cardSource, /desktopBridge\.openChatgptUsage\(\)/);
    const ipc = fs.readFileSync(path.join(appRoot, "src", "lib", "ipc.ts"), "utf8");
    assert.match(ipc, /openChatgptUsage: \(\) => getBridge\(\)\.openExternal\("https:\/\/chatgpt\.com\/settings\/usage"\)/);
    assert.doesNotMatch(cardSource, /importCodexAuth|refreshChatgptQuota|auth\.json/);
  });
});

describe("Sign in with ChatGPT in the desktop shell", () => {
  const source = fs.readFileSync(path.join(appRoot, "electron", "main.cjs"), "utf8");
  const handler = source.slice(
    source.indexOf("async function handleV1ChatgptLoginStart"),
    source.indexOf("async function handlePickSingleFile"),
  );
  const port = 40192;
  const origin = "http://127.0.0.1:" + port;
  const authorization = () => {
    const url = new URL("https://auth.openai.com/api/accounts/authorize");
    url.search = new URLSearchParams({
      client_id: "dynamic_agent_client",
      ext_agent_host_id: "urn:uuid:308fe705-56d2-491f-85a3-717c50b9a32c",
      agent_name_hint: "Subwake",
      response_type: "code",
      resource: "https://api.openai.com/v1",
      redirect_uri: origin + "/auth/callback",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      code_challenge_method: "S256",
      code_challenge: "A".repeat(43),
      state: "test-state",
      nonce: "test-nonce",
    }).toString();
    return url;
  };
  function fixture(url, failOpen = false) {
    const opened = [];
    const requests = [];
    const login = vm.runInNewContext(handler + "\nhandleV1ChatgptLoginStart", {
      URL,
      async v1Request(method, route, body) {
        requests.push([method, route, { ...body }]);
        return { authorization_url: String(url), callback_port: port, expires_at: 12345 };
      },
      shell: {
        async openExternal(href) {
          if (failOpen) throw new Error("No external browser");
          opened.push(href);
        },
      },
    });
    return { login, opened, requests };
  }

  it("opens the official PKCE URL externally and only returns status to the renderer", async () => {
    const url = authorization();
    const { login, opened, requests } = fixture(url);
    const result = await login({ consent: "true", extra: "ignored" });
    assert.deepEqual({ ...result }, { ok: true, callback_port: port, expires_at: 12345 });
    assert.deepEqual(opened, [url.href]);
    assert.deepEqual(requests, [["POST", "/auth/chatgpt/login/start", { consent: false }]]);
  });

  it("only accepts a continuation for the requested profile on the assigned loopback port", async () => {
    const key = "a".repeat(64);
    const url = origin + "/auth/continue?key=" + key;
    const { login, opened, requests } = fixture(url);
    const options = { account_id: "profile-1", consent: true };
    await login(options);
    assert.deepEqual(opened, [url]);
    assert.deepEqual(requests[0][2], options);
    await assert.rejects(fixture(url).login(), /untrusted/);
    await assert.rejects(fixture(url.replace(String(port), "40193")).login(options), /untrusted/);
    await assert.rejects(fixture(url + "&other=1").login(options), /untrusted/);
    await assert.rejects(login({ account_id: "../not-a-profile" }), /Invalid ChatGPT profile/);
    assert.equal(requests.length, 1);
  });

  it("refuses other origins, ambiguous callbacks and flows without plan authorization", async () => {
    for (const alter of [
      (u) => { u.host = "example.invalid"; },
      (u) => { u.searchParams.append("redirect_uri", origin + "/auth/callback"); },
      (u) => { u.searchParams.set("redirect_uri", origin + "/other"); },
      (u) => { u.searchParams.set("client_id", "unrelated-client"); },
      (u) => { u.searchParams.set("scope", "openid"); },
      (u) => { u.searchParams.set("code_challenge_method", "plain"); },
      (u) => { u.searchParams.delete("state"); },
      (u) => { u.searchParams.delete("nonce"); },
      (u) => { u.searchParams.set("id_token_hint", "example"); },
    ]) {
      const url = authorization();
      alter(url);
      const { login, opened } = fixture(url);
      await assert.rejects(login(), /untrusted/);
      assert.equal(opened.length, 0);
    }
  });

  it("cancels the pending callback when the system browser cannot open", async () => {
    const { login, requests } = fixture(authorization(), true);
    await assert.rejects(login(), /Unable to open the system browser/);
    assert.deepEqual(requests[1], ["POST", "/auth/chatgpt/login/cancel", {}]);
  });
});
