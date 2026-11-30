import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const desktopRoot = path.resolve(appRoot, "..");
const require = createRequire(import.meta.url);

const nativeClientMod = require(
  path.join(appRoot, "electron", "nativeAppServerClient.cjs")
);

const {
  ALLOWED_NATIVE_RPC_METHODS,
  parseJsonRpcLine,
  parseAgentRoleToml,
  resolveNativeLaunchSpec,
  NativeAppServerClient,
} = nativeClientMod;

describe("parseJsonRpcLine", () => {
  it("parses JSON-RPC success and error responses with or without jsonrpc field", () => {
    const okLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      result: { userAgent: "codex/1.0" },
    });
    assert.deepEqual(parseJsonRpcLine(okLine + "\r"), {
      kind: "response",
      id: 7,
      result: { userAgent: "codex/1.0" },
      error: undefined,
    });

    const codexErrLine = JSON.stringify({
      id: "req-42",
      error: { code: -32602, message: "Invalid params", data: { field: "cwd" } },
    });
    assert.deepEqual(parseJsonRpcLine(codexErrLine), {
      kind: "response",
      id: "req-42",
      result: undefined,
      error: { code: -32602, message: "Invalid params", data: { field: "cwd" } },
    });
  });

  it("parses notifications with and without emittedAtMs", () => {
    const notif = JSON.stringify({
      method: "item/agentMessage/delta",
      params: { threadId: "t1", delta: "Hello" },
      emittedAtMs: 1730000000123,
    });
    assert.deepEqual(parseJsonRpcLine(notif), {
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "t1", delta: "Hello" },
      emittedAtMs: 1730000000123,
    });

    const minimalNotif = JSON.stringify({ method: "thread/status/changed" });
    assert.deepEqual(parseJsonRpcLine(minimalNotif), {
      kind: "notification",
      method: "thread/status/changed",
      params: {},
    });
  });

  it("parses server requests (approvals and user input prompts)", () => {
    const req = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t1", command: "npm test" },
    });
    assert.deepEqual(parseJsonRpcLine(req), {
      kind: "serverRequest",
      requestId: 99,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t1", command: "npm test" },
    });

    const strIdReq = JSON.stringify({
      id: "srv-1",
      method: "item/tool/requestUserInput",
      params: { questions: [{ id: "q1", question: "Continue?" }] },
    });
    assert.deepEqual(parseJsonRpcLine(strIdReq), {
      kind: "serverRequest",
      requestId: "srv-1",
      method: "item/tool/requestUserInput",
      params: { questions: [{ id: "q1", question: "Continue?" }] },
    });
  });

  it("returns null for empty, whitespace, malformed, or non-JSON-RPC lines", () => {
    assert.equal(parseJsonRpcLine(""), null);
    assert.equal(parseJsonRpcLine("   \r"), null);
    assert.equal(parseJsonRpcLine("{not valid json"), null);
    assert.equal(parseJsonRpcLine("123"), null);
    assert.equal(parseJsonRpcLine('"string"'), null);
    assert.equal(parseJsonRpcLine("[]"), null);
    assert.equal(parseJsonRpcLine("null"), null);
    assert.equal(parseJsonRpcLine("{}"), null);
    assert.equal(parseJsonRpcLine(JSON.stringify({ id: 1 })), null);
    assert.equal(parseJsonRpcLine(JSON.stringify({ method: "" })), null);
    assert.equal(parseJsonRpcLine(/** @type {any} */ (null)), null);
  });
});

describe("ALLOWED_NATIVE_RPC_METHODS", () => {
  const EXPECTED_METHODS = [
    "project/list",
    "project/read",
    "project/create",
    "project/update",
    "project/delete",
    "project/move",
    "thread/list",
    "thread/start",
    "thread/resume",
    "thread/read",
    "thread/turns/list",
    "thread/name/set",
    "thread/archive",
    "thread/unarchive",
    "thread/delete",
    "thread/fork",
    "thread/compact/start",
    "thread/settings/update",
    "thread/metadata/update",
    "thread/unsubscribe",
    "thread/memory/read",
    "thread/memoryMode/set",
    "thread/revert",
    "thread/approveGuardianDeniedAction",
    "thread/shellCommand",
    "thread/backgroundTerminals/list",
    "thread/backgroundTerminals/terminate",
    "thread/backgroundTerminals/clean",
    "thread/queue/add",
    "thread/queue/list",
    "thread/queue/update",
    "thread/queue/delete",
    "thread/queue/reorder",
    "thread/queue/start",
    "threadSection/list",
    "threadSection/create",
    "thread/section/move",
    "collaborationMode/list",
    "turn/start",
    "turn/steer",
    "turn/interrupt",
    "review/start",
    "skills/list",
    "skills/config/write",
    "skills/extraRoots/set",
    "plugin/list",
    "plugin/installed",
    "plugin/search",
    "plugin/read",
    "plugin/install",
    "plugin/uninstall",
    "app/list",
    "app/installed",
    "marketplace/add",
    "marketplace/remove",
    "marketplace/upgrade",
    "mcpServerStatus/list",
    "config/mcpServer/reload",
    "mcpServer/oauth/login",
    "hooks/list",
    "externalAgentConfig/detect",
    "externalAgentConfig/import",
    "externalAgentConfig/import/readHistories",
    "config/read",
    "config/value/write",
    "config/batchWrite",
    "configRequirements/read",
    "experimentalFeature/list",
    "experimentalFeature/enablement/set",
    "permissionProfile/list",
    "account/read",
    "account/logout",
    "account/rateLimits/read",
    "account/usage/read",
    "memory/status",
    "memory/reset",
    "windowsSandbox/readiness",
    "windowsSandbox/setupStart",
    "server/diagnostics",
    "fuzzyFileSearch",
    "fs/readFile",
    "model/list",
  ];

  it("includes every approved native app-server RPC method", () => {
    for (const method of EXPECTED_METHODS) {
      assert.equal(
        ALLOWED_NATIVE_RPC_METHODS.has(method),
        true,
        `Expected method to be allowed: ${method}`
      );
    }
    assert.equal(ALLOWED_NATIVE_RPC_METHODS.size, EXPECTED_METHODS.length);
  });

  it("rejects arbitrary and unsafe RPC methods", () => {
    const unsafeMethods = [
      "fs/writeFile",
      "fs/deleteFile",
      "fs/remove",
      "command/exec",
      "command/exec/write",
      "shell/exec",
      "initialize",
      "initialized",
      "shutdown",
      "account/login/start",
      "../project/list",
      "",
    ];
    for (const method of unsafeMethods) {
      assert.equal(
        ALLOWED_NATIVE_RPC_METHODS.has(method),
        false,
        `Expected unsafe method to be rejected: ${method}`
      );
    }
  });
});

describe("parseAgentRoleToml", () => {
  it("parses built-in subwake_worker.toml and subwake_reviewer.toml accurately", () => {
    const workerPath = path.join(desktopRoot, "agents", "subwake_worker.toml");
    const workerRaw = fs.readFileSync(workerPath, "utf8");
    const worker = parseAgentRoleToml(workerRaw, {
      scope: "builtin",
      path: workerPath,
      readOnly: true,
    });

    assert.equal(worker.id, "builtin:subwake_worker");
    assert.equal(worker.name, "subwake_worker");
    assert.match(worker.description, /isolated Git worktree/);
    assert.equal(worker.scope, "builtin");
    assert.equal(worker.readOnly, true);
    assert.equal(worker.path, workerPath);
    assert.equal(worker.context, "summary");
    assert.equal(worker.isolation, "worktree");
    assert.equal(worker.memory, "local");
    assert.equal(worker.content, workerRaw);

    const reviewerPath = path.join(desktopRoot, "agents", "subwake_reviewer.toml");
    const reviewerRaw = fs.readFileSync(reviewerPath, "utf8");
    const reviewer = parseAgentRoleToml(reviewerRaw, {
      scope: "builtin",
      path: reviewerPath,
      readOnly: true,
    });

    assert.equal(reviewer.id, "builtin:subwake_reviewer");
    assert.equal(reviewer.name, "subwake_reviewer");
    assert.equal(reviewer.context, "summary");
    assert.equal(reviewer.memory, "local");
    assert.deepEqual(reviewer.disallowedTools, [
      "apply_patch",
      "spawn_agent",
      "run_skill",
    ]);
  });

  it("handles multiline strings, comments, multiline arrays, model/effort, and unrelated tables", () => {
    const sample = String.raw`
# Header comment
name = "security_auditor"
description = "Audit \"critical\" code paths" # inline comment
model = "gpt-5.4"
model_reasoning_effort = "high"
developer_instructions = """
Inspect security invariants carefully.
Never ignore "quoted" text or # hashes inside multiline strings.
"""

[other_section]
name = "should_not_override_root_name"
context = "should_not_override_subwake"

[subwake]
context = 'full'
isolation = "worktree"
memory = "project"
tools = [
  "read_file", # allow reading
  "exec_command",
]
disallowed_tools = ["apply_patch", "spawn_agent"]
skills = ["owasp-review", "sec-audit"]
checks = [
  "npm test",
  "npm run typecheck",
]
`;
    const entry = parseAgentRoleToml(sample, {
      scope: "project",
      path: "C:\\repo\\.codex\\subwake-agents\\security_auditor.toml",
      readOnly: false,
    });

    assert.equal(entry.id, "project:security_auditor");
    assert.equal(entry.name, "security_auditor");
    assert.equal(entry.description, 'Audit "critical" code paths');
    assert.equal(entry.model, "gpt-5.4");
    assert.equal(entry.effort, "high");
    assert.equal(entry.context, "full");
    assert.equal(entry.isolation, "worktree");
    assert.equal(entry.memory, "project");
    assert.deepEqual(entry.tools, ["read_file", "exec_command"]);
    assert.deepEqual(entry.disallowedTools, ["apply_patch", "spawn_agent"]);
    assert.deepEqual(entry.skills, ["owasp-review", "sec-audit"]);
    assert.deepEqual(entry.checks, ["npm test", "npm run typecheck"]);
    assert.equal(entry.scope, "project");
    assert.equal(entry.readOnly, false);
  });

  it("supports dotted keys and effort alias fallback", () => {
    const sample = `
name = "fast_helper"
description = "Quick helper"
effort = "low"
subwake.context = "summary"
subwake.isolation = "none"
`;
    const entry = parseAgentRoleToml(sample, { scope: "user" });
    assert.equal(entry.name, "fast_helper");
    assert.equal(entry.effort, "low");
    assert.equal(entry.context, "summary");
    assert.equal(entry.isolation, "none");
  });
});

describe("resolveNativeLaunchSpec", () => {
  const fakeRepo = "F:\\fake-repo";
  const fakeDesktop = "F:\\fake-repo\\desktop";

  it("prefers SubwakeBackend.exe on win32", () => {
    const backendPath = path.join(fakeDesktop, "SubwakeBackend.exe");
    const spec = resolveNativeLaunchSpec({
      platform: "win32",
      repoRoot: fakeRepo,
      desktopRoot: fakeDesktop,
      env: {},
      fileExists: (p) => p === backendPath,
    });

    assert.equal(spec.kind, "subwake-backend");
    assert.equal(spec.command, backendPath);
    assert.deepEqual(spec.args, ["app-server"]);
  });

  it("falls back to subwake-runtime wrapping codex when SubwakeBackend.exe is absent", () => {
    const runtimePath = path.join(fakeRepo, "codex-rs", "target", "release", "subwake-runtime.exe");
    const codexPath = path.join(fakeRepo, "codex-rs", "target", "debug", "codex.exe");
    const spec = resolveNativeLaunchSpec({
      platform: "win32",
      repoRoot: fakeRepo,
      desktopRoot: fakeDesktop,
      env: {},
      fileExists: (p) => p === runtimePath || p === codexPath,
    });

    assert.equal(spec.kind, "subwake-runtime");
    assert.equal(spec.command, runtimePath);
    assert.deepEqual(spec.args, [
      "--native",
      codexPath,
      "--runtime",
      path.join(fakeDesktop, "runtime"),
      "--",
      "app-server",
      "-c",
      "features.multi_agent_v2={enabled=true,non_code_mode_only=false}",
      "-c",
      "features.step_model_switching=true",
    ]);
  });

  it("falls back to direct codex when neither SubwakeBackend.exe nor subwake-runtime exists", () => {
    const codexPath = path.join(fakeRepo, "codex-rs", "target", "debug", "codex.exe");
    const spec = resolveNativeLaunchSpec({
      platform: "win32",
      repoRoot: fakeRepo,
      desktopRoot: fakeDesktop,
      env: {},
      fileExists: (p) => p === codexPath,
    });

    assert.equal(spec.kind, "codex-direct");
    assert.equal(spec.command, codexPath);
    assert.deepEqual(spec.args, [
      "app-server",
      "-c",
      "features.multi_agent_v2={enabled=true,non_code_mode_only=false}",
      "-c",
      "features.step_model_switching=true",
    ]);
  });

  it("throws a helpful error when no native binary is available", () => {
    assert.throws(
      () =>
        resolveNativeLaunchSpec({
          platform: "win32",
          repoRoot: fakeRepo,
          desktopRoot: fakeDesktop,
          env: {},
          fileExists: () => false,
        }),
      /Cannot locate native Codex app-server binary/
    );
  });
});

describe("NativeAppServerClient (mock stdio JSON-RPC 2.0)", () => {
  function createMockChild(onClientMessage) {
    const child = new EventEmitter();
    child.pid = 4242;
    child.killed = false;
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      child.killed = true;
      child.exitCode = 0;
    };

    let inBuf = "";
    child.stdin.setEncoding("utf8");
    child.stdin.on("data", (chunk) => {
      inBuf += chunk;
      let idx;
      while ((idx = inBuf.indexOf("\n")) !== -1) {
        const line = inBuf.slice(0, idx).trim();
        inBuf = inBuf.slice(idx + 1);
        if (line) {
          onClientMessage(JSON.parse(line), child);
        }
      }
    });

    return child;
  }

  it("performs initialize handshake, multiplexes concurrent requests across split UTF-8 chunks, and handles server requests", async () => {
    const receivedFromClient = [];
    let activeChild = null;

    const client = new NativeAppServerClient({
      defaultTimeoutMs: 5000,
      resolveLaunchSpec: () => ({
        kind: "mock",
        command: "mock-codex",
        args: ["app-server"],
        runtimeDir: "",
        agentDir: "",
        cwd: process.cwd(),
        extraPathDir: null,
      }),
      spawnFn: () => {
        activeChild = createMockChild((msg, child) => {
          receivedFromClient.push(msg);
          if (msg.method === "initialize") {
            child.stdout.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { userAgent: "codex-mock/2.0" },
              }) + "\n"
            );
          } else if (msg.method === "project/list") {
            // Respond second to test out-of-order multiplexing and split UTF-8 bytes
            setTimeout(() => {
              const raw = Buffer.from(
                JSON.stringify({
                  id: msg.id,
                  result: { data: [{ id: "p1", name: "中文项目🚀" }] },
                }) + "\r\n",
                "utf8"
              );
              // Split right inside multi-byte UTF-8 sequence
              const splitAt = Math.floor(raw.length / 2);
              child.stdout.write(raw.subarray(0, splitAt));
              child.stdout.write(raw.subarray(splitAt));
            }, 15);
          } else if (msg.method === "model/list") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { data: [{ id: "gpt-5.4" }] } }) +
                "\n"
            );
          }
        });
        return activeChild;
      },
    });

    const events = [];
    const unsubscribe = client.onEvent((evt) => events.push(evt));

    const [projects, models] = await Promise.all([
      client.request("project/list", {}),
      client.request("model/list", { includeHidden: false }),
    ]);

    assert.deepEqual(projects, { data: [{ id: "p1", name: "中文项目🚀" }] });
    assert.deepEqual(models, { data: [{ id: "gpt-5.4" }] });
    assert.deepEqual(client.getStatus(), {
      state: "ready",
      pid: 4242,
      error: null,
      userAgent: "codex-mock/2.0",
    });

    // Verify handshake messages
    assert.equal(receivedFromClient[0].method, "initialize");
    assert.equal(receivedFromClient[0].params.clientInfo.name, "subwake-desktop");
    assert.equal(receivedFromClient[0].params.capabilities.experimentalApi, true);
    assert.equal(receivedFromClient[1].method, "initialized");

    // Emit server notification and serverRequest
    activeChild.stdout.write(
      JSON.stringify({
        method: "turn/started",
        params: { threadId: "thr-1" },
        emittedAtMs: 123456,
      }) + "\n"
    );
    activeChild.stdout.write(
      JSON.stringify({
        id: "srv-req-7",
        method: "item/commandExecution/requestApproval",
        params: { command: "git status" },
      }) + "\n"
    );

    const notif = events.find((e) => e.kind === "notification");
    assert.deepEqual(notif, {
      kind: "notification",
      method: "turn/started",
      params: { threadId: "thr-1" },
      emittedAtMs: 123456,
    });

    const srvReq = events.find((e) => e.kind === "serverRequest");
    assert.deepEqual(srvReq, {
      kind: "serverRequest",
      requestId: "srv-req-7",
      method: "item/commandExecution/requestApproval",
      params: { command: "git status" },
    });

    // Respond to serverRequest
    const respRes = client.respond("srv-req-7", { decision: "accept" });
    assert.deepEqual(respRes, { ok: true });
    await new Promise((r) => setImmediate(r));
    const sentReply = receivedFromClient[receivedFromClient.length - 1];
    assert.deepEqual(sentReply, {
      jsonrpc: "2.0",
      id: "srv-req-7",
      result: { decision: "accept" },
    });

    unsubscribe();
    const stoppedStatus = await client.shutdown();
    assert.equal(stoppedStatus.state, "stopped");
  });

  it("rejects pending requests when process exits unexpectedly", async () => {
    let activeChild = null;
    const client = new NativeAppServerClient({
      defaultTimeoutMs: 5000,
      resolveLaunchSpec: () => ({
        kind: "mock",
        command: "mock-codex",
        args: ["app-server"],
        runtimeDir: "",
        agentDir: "",
        cwd: process.cwd(),
        extraPathDir: null,
      }),
      spawnFn: () => {
        activeChild = createMockChild((msg, child) => {
          if (msg.method === "initialize") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { userAgent: "mock" } }) + "\n"
            );
          } else if (msg.method === "thread/list") {
            child.stderr.write("fatal crash");
            child.emit("exit", 1, null);
          }
        });
        return activeChild;
      },
    });

    await assert.rejects(
      () => client.request("thread/list", {}),
      /exited \(exit code 1\): fatal crash/
    );
    assert.equal(client.getStatus().state, "error");
    await client.shutdown();
  });

  it("propagates JSON-RPC error codes/data, enforces per-request timeouts, and recovers via restart()", async () => {
    let spawnCount = 0;
    const client = new NativeAppServerClient({
      defaultTimeoutMs: 500,
      resolveLaunchSpec: () => ({
        kind: "mock",
        command: "mock-codex",
        args: ["app-server"],
        runtimeDir: "",
        agentDir: "",
        cwd: process.cwd(),
        extraPathDir: null,
      }),
      spawnFn: () => {
        spawnCount += 1;
        return createMockChild((msg, child) => {
          if (msg.method === "initialize") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { userAgent: `mock/${spawnCount}` } }) +
                "\n"
            );
          } else if (msg.method === "plugin/read") {
            child.stdout.write(
              JSON.stringify({
                id: msg.id,
                error: { code: -32004, message: "Plugin not found", data: { id: "x" } },
              }) + "\n"
            );
          } else if (msg.method === "memory/status") {
            // Intentionally never respond to trigger timeout
          } else if (msg.method === "account/read") {
            child.stdout.write(
              JSON.stringify({ id: msg.id, result: { account: null, userId: null } }) +
                "\n"
            );
          }
        });
      },
    });

    await assert.rejects(
      () => client.request("plugin/read", { id: "x" }),
      (err) => {
        assert.equal(err.message, "Plugin not found");
        assert.equal(err.code, -32004);
        assert.deepEqual(err.data, { id: "x" });
        return true;
      }
    );

    await assert.rejects(
      () => client.request("memory/status", {}, { timeout: 40 }),
      /timed out after 40ms/
    );

    const restarted = await client.restart();
    assert.equal(restarted.state, "ready");
    assert.equal(restarted.userAgent, "mock/2");
    assert.equal(spawnCount, 2);

    const account = await client.request("account/read", {});
    assert.deepEqual(account, { account: null, userId: null });

    await client.shutdown();
  });
});

describe("electron/main.cjs & preload.cjs v0.3.0 bridge contract check", () => {
  it("registers agent-role, tray IPC handlers and open-quick menu without Codex app-server IPCs", () => {
    const mainSource = fs.readFileSync(
      path.join(appRoot, "electron", "main.cjs"),
      "utf8"
    );
    for (const channel of [
      "subwake:list-agent-roles",
      "subwake:save-agent-role",
      "subwake:delete-agent-role",
      "subwake:get-tray-settings",
      "subwake:set-tray-settings",
    ]) {
      assert.ok(
        mainSource.includes(`"${channel}"`),
        `Expected main.cjs to reference IPC channel ${channel}`
      );
    }

    // Per HANDOFF.md v0.3.0: legacy Codex app-server IPCs and sidebar state read must be removed
    for (const removedChannel of [
      "subwake:native-rpc",
      "subwake:native-respond",
      "subwake:native-status",
      "subwake:native-restart",
      "subwake:native-event",
      "subwake:read-codex-sidebar-state",
    ]) {
      assert.ok(
        !mainSource.includes(`"${removedChannel}"`),
        `Expected main.cjs to remove legacy Codex IPC channel ${removedChannel}`
      );
    }

    for (const cmd of [
      "open-quick",
      "open-skills",
      "open-plugins",
      "open-mcp",
      "open-agents",
      "open-settings",
    ]) {
      assert.ok(
        mainSource.includes(`"${cmd}"`),
        `Expected main.cjs menu to emit ${cmd}`
      );
    }

    assert.match(mainSource, /new Tray\(/);
    assert.match(mainSource, /closeToTray/);
    assert.match(mainSource, /SAFE_AGENT_ROLE_FILENAME_RE/);
  });

  it("exposes required bridge methods and omits legacy Codex app-server methods in preload.cjs", () => {
    const preloadSource = fs.readFileSync(
      path.join(appRoot, "electron", "preload.cjs"),
      "utf8"
    );
    for (const method of [
      "listAgentRoles(",
      "saveAgentRole(",
      "deleteAgentRole(",
      "getTraySettings(",
      "setTraySettings(",
    ]) {
      assert.ok(
        preloadSource.includes(method),
        `Expected preload.cjs to expose ${method}`
      );
    }

    for (const removedMethod of [
      "nativeRpc(",
      "nativeRespond(",
      "getNativeStatus(",
      "restartNative(",
      "onNativeEvent(",
      "readCodexSidebarState(",
    ]) {
      assert.ok(
        !preloadSource.includes(removedMethod),
        `Expected preload.cjs to remove legacy method ${removedMethod}`
      );
    }
  });
});
