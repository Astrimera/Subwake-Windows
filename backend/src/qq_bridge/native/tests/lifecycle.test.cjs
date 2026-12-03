"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs/promises");
const path = require("node:path");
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

test("telemetry initialization alone does not declare the QQ session ready", async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "codey-qq-contract-"));
  let listener;
  const kernel = { profile, self: { uin: "123456789", uid: "u_test" }, listeners: [],
    login: { getMachineGuid: () => "00000000000000000000000000000000" },
    session: { init: (_config, _depends, _dispatch, value) => { listener = value; }, startNT() {} } };
  try {
    let done = false;
    const ready = initializeSession(kernel).then(() => { done = true; });
    listener.onOpentelemetryInit({ is_init: true });
    await new Promise(setImmediate);
    assert.equal(done, false);
    listener.onSessionInitComplete({});
    await ready;
    assert.equal(done, true);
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
