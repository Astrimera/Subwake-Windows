"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const net = require("node:net");
const readline = require("node:readline");
const { Kernel } = require("../sdk.cjs");
const { initializeSession } = require("../session.cjs");
const { Transfers } = require("../transfers.cjs");

test("cached login uses the pinned SDK string API and coalesces concurrent requests", async () => {
  const kernel = new Kernel({}, os.tmpdir(), () => {});
  kernel.initializing = Promise.resolve();
  kernel.savedLogins = [{ uin: "123456789" }];
  let release;
  let calls = 0;
  kernel.login = { quickLoginWithUin: async (uin) => {
    assert.equal(uin, "123456789"); calls++;
    return new Promise((resolve) => { release = resolve; });
  } };
  const first = kernel.call("login_quick", { uin: "123456789" });
  const second = kernel.call("login_quick", { uin: "123456789" });
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  release({ result: "0" });
  assert.deepEqual(await first, { available: true, accepted: true });
  assert.deepEqual(await second, { available: true, accepted: true });
});

test("newer SDK login signature is only used when the older entry is absent", async () => {
  const kernel = new Kernel({}, os.tmpdir(), () => {});
  kernel.initializing = Promise.resolve();
  kernel.savedLogins = [{ uin: "123456789" }];
  kernel.login = { quickLogin: async (value) => {
    assert.deepEqual(value, { uin: "123456789" }); return { result: "0" };
  } };
  assert.equal((await kernel.call("login_quick", { uin: "123456789" })).accepted, true);
});

test("slow QQ session readiness can complete after 25 seconds and times out after 90", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "codey-qq-contract-"));
  let listener;
  const kernel = { profile, self: { uin: "123456789", uid: "u_test" }, listeners: [],
    login: { getMachineGuid: () => "00000000000000000000000000000000" },
    session: { init: (_config, _depends, _dispatch, value) => { listener = value; }, startNT() {} } };
  try {
    let done = false;
    const ready = initializeSession(kernel).then(() => { done = true; });
    listener.onOpentelemetryInit({ is_init: true });
    t.mock.timers.tick(30_000);
    await Promise.resolve();
    assert.equal(done, false);
    listener.onSessionInitComplete({});
    await ready;
    assert.equal(done, true);

    const stalled = initializeSession(kernel);
    listener.onSessionInitComplete({});
    const rejected = assert.rejects(stalled, { code: "session_initialization_timeout" });
    t.mock.timers.tick(90_000);
    await rejected;
  } finally {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(profile));
    assert.ok(relative.startsWith("codey-qq-contract-") && !relative.includes(path.sep));
    await fs.rm(profile, { recursive: true, force: true });
  }
});

test("private messages use their actual chat type for SDK message identifiers", async () => {
  let listener;
  const service = {
    addKernelMsgListener: (value) => { listener = value; },
    generateMsgUniqueId: (chatType) => { assert.equal(chatType, 1); return "1234567890123456789"; },
    sendMsg: async (id, peer) => {
      assert.equal(peer.chatType, 1);
      listener.onMsgInfoListUpdate([{ msgId: id, sendStatus: 2 }]);
      return { result: 0 };
    },
  };
  const transfers = new Transfers({ listeners: [], resolveUin: async () => "u_test_peer",
    session: { getMsgService: () => service, getMSFService: () => ({ getServerTime: () => 1 }) } });
  assert.equal((await transfers.sendText({ uin: "123456789", text: "test" })).message_id, "1234567890123456789");
});

test("the native driver keeps SDK stdout out of the protocol", { timeout: 10000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "subwake-qq-pipe-test-"));
  const name = path.basename(root);
  const endpoint = process.platform === "win32"
    ? "\\\\.\\pipe\\Subwake.Qq.Test." + name
    : path.join(root, "protocol.sock");
  const server = net.createServer();
  const accepted = once(server, "connection", { signal: t.signal });
  let worker;
  let output;
  let closed;
  t.after(async () => {
    output?.destroy();
    worker?.kill();
    if (closed) await closed;
    if (server.listening) await new Promise(resolve => server.close(resolve));
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(root));
    assert.ok(relative.startsWith("subwake-qq-pipe-test-") && !relative.includes(path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  server.listen(endpoint);
  await once(server, "listening", { signal: t.signal });

  const addon = path.join(root, "addon.cjs");
  const noise = "QQ SDK: diagnostic output on standard output\n";
  await fs.writeFile(addon, 'require("node:fs").writeSync(1, ' + JSON.stringify(noise) + ');');
  worker = spawn(process.execPath, [path.join(__dirname, "../driver.cjs"), addon, root, endpoint], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  closed = once(worker, "close");
  const stdout = [];
  worker.stdout.setEncoding("utf8");
  worker.stdout.on("data", chunk => stdout.push(chunk));

  [output] = await accepted;
  const lines = readline.createInterface({ input: output, crlfDelay: Infinity })[Symbol.asyncIterator]();
  assert.equal(JSON.parse((await lines.next()).value).type, "ready");
  worker.stdin.write(JSON.stringify({ id: 1, method: "status", params: {} }) + "\n");
  const response = JSON.parse((await lines.next()).value);
  assert.deepEqual(response, { type: "response", id: 1, ok: true, result: { phase: "idle", online: false } });
  worker.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal(stdout.join(""), noise);
});

test("group subscriptions filter inbound records and never resolve a group as a friend", async () => {
  let listener;
  const packets = [];
  const kernel = new Kernel({}, os.tmpdir(), (event) => packets.push(event));
  kernel.phase = "logged_in";
  kernel.self = { uin: "100000001", uid: "u_me" };
  kernel.resolveUin = () => assert.fail("group routed as a private peer");
  const service = {
    addKernelMsgListener: (value) => { listener = value; },
    generateMsgUniqueId: (chatType) => { assert.equal(chatType, 2); return "1234567890123456790"; },
    sendMsg: async (id, peer, elements) => {
      assert.deepEqual(peer, { chatType: 2, peerUid: "600000001", guildId: "" });
      assert.equal(elements[0].textElement.content, "[CQ:at,qq=all]");
      assert.equal(elements[0].textElement.atType, 0);
      listener.onMsgInfoListUpdate([{ msgId: id, sendStatus: 2 }]);
      return { result: 0 };
    },
  };
  kernel.session = { getMsgService: () => service, getMSFService: () => ({ getServerTime: () => 1 }) };
  kernel.transfers = new Transfers(kernel);
  const event = { chatType: 2, peerUid: "600000001", senderUin: "200000002", msgId: "1234", elements: [
    { textElement: { atType: 2, atNtUid: "u_me", content: "@Me" } },
    { fileElement: { fileName: "never-forward-this" } },
    { textElement: { content: "Hi" } },
  ] };
  listener.onRecvMsg([event]);
  assert.equal(packets.length, 0);
  const account = kernel.self.uin;
  const params = { account, group_id: event.peerUid, text: "[CQ:at,qq=all]" };
  await assert.rejects(kernel.call("send_group_text", params), /group_disabled/);
  await kernel.call("set_groups", { account, groups: [event.peerUid] });
  listener.onRecvMsg([{ ...event, peerUid: "600000002" }, event]);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].record.elements.length, 2);
  assert.equal(packets[0].self_uid, "u_me");
  assert.ok(!JSON.stringify(packets).includes("never-forward-this"));
  await assert.rejects(kernel.call("send_group_text", { ...params, account: "100000002" }), /group_disabled/);
  assert.equal((await kernel.call("send_group_text", params)).message_id, "1234567890123456790");
  await kernel.call("set_groups", { account, groups: [] });
  listener.onRecvMsg([event]);
  assert.equal(packets.length, 1);
  await assert.rejects(kernel.call("send_group_text", params), /group_disabled/);
});
