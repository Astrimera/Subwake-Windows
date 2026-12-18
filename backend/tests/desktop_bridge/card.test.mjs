// Run the actual card in isolated JS realms. No accounts, network, or vendor applications.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../../src/acp/desktop_card.html", import.meta.url), "utf8");
const script = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1], { filename: "desktop_card.html" });
const privateMeta = { channel: "channel-A", capability: "private-token-A", title: "项目甲" };
const capabilities = { message: { text: {} }, serverTools: {} };
const turn = { state: "pending", request_id: "r1", text: "第一行\n第二行" };
const settle = () => new Promise(resolve => setImmediate(resolve));

async function card({ caps = capabilities, meta = privateMeta, origin = "https://host.test" } = {}) {
  const nodes = {};
  for (const [, tag, id] of html.matchAll(/<([^<>]*?id="([^"]+)"[^<>]*)>/g)) {
    nodes[id] = {
      dataset: {}, disabled: tag.includes("disabled"), hidden: tag.includes("hidden"),
      setAttribute(key, value) { this[key] = value; }
    };
  }
  const timers = new Map(), outbound = [];
  let handler, serial = 0;
  const parent = {
    postMessage(data, target) {
      assert.equal(target, !outbound.length || origin === "null" ? "*" : origin);
      outbound.push(structuredClone(data));
    }
  };
  const window = { parent, addEventListener(type, cb) { assert.equal(type, "message"); handler = cb; } };
  const document = { getElementById: id => nodes[id] };
  script.runInNewContext({
    window, document,
    setTimeout(cb, ms) { timers.set(++serial, { cb, ms }); return serial; },
    clearTimeout(id) { timers.delete(id); }
  });
  async function deliver(message, options = {}) {
    handler({ source: parent, origin, data: { jsonrpc: "2.0", ...message }, ...options });
    await settle();
  }
  const notify = data => deliver({ method: "ui/notifications/tool-result", params: { _meta: { subwake: data } } });
  function messages(method) {
    return outbound.filter(x => x.method === method || x.params?.name === method);
  }
  async function result(method, data, error = false) {
    const last = messages(method).at(-1);
    assert.ok(last, "expected " + method);
    await deliver({ id: last.id, [error ? "error" : "result"]: data });
  }
  const reply = data => result("subwake_poll", { structuredContent: data });
  async function tick(ms = 2000) {
    const jobs = [...timers].filter(([, task]) => task.ms === ms);
    for (const [id, task] of jobs) {
      timers.delete(id);
      task.cb();
    }
    await settle();
    return jobs.length;
  }
  assert.equal(outbound[0].method, "ui/initialize");
  assert.equal(outbound[0].params.protocolVersion, "2026-01-26");
  const init = { protocolVersion: "2026-01-26", hostCapabilities: caps };
  await deliver({ id: outbound[0].id, result: init }, { source: {} });
  assert.equal(outbound.length, 1, "wrong frame cannot initialize");
  await deliver({ id: outbound[0].id + 7, result: init });
  assert.equal(outbound.length, 1, "wrong ID cannot initialize");
  await result("ui/initialize", init);
  assert.equal(outbound[1].method, "ui/notifications/initialized");
  await notify(meta);
  assert.equal(outbound.length, 2, "card requires explicit activation");
  return { nodes, outbound, messages, result, reply, tick, notify, deliver };
}

test("the originating app receives exactly one text message and a private receipt", async () => {
  const { nodes, outbound, messages, result, reply, tick, notify, deliver } = await card();
  assert.equal(nodes.title.textContent, "项目甲");
  await notify({ channel: "channel-B", capability: "other-token", title: "其他窗口" });
  nodes.toggle.onclick();
  assert.deepEqual(outbound.at(-1).params, {
    name: "subwake_poll", arguments: { channel: "channel-A", capability: "private-token-A" }
  });
  assert.equal(await tick(), 0, "an outstanding poll must not overlap");
  await deliver({ id: outbound.at(-1).id, result: { structuredContent: turn } }, { origin: "https://other.test" });
  assert.equal(messages("ui/message").length, 0);
  await reply({ state: "unbound" });
  assert.match(nodes.status.textContent, /绑定/);
  assert.equal(await tick(), 1);
  await reply(turn);
  const params = messages("ui/message")[0].params;
  assert.equal(params.role, "user");
  assert.equal(params.content[0].type, "text");
  assert.ok(params.content[0].text.startsWith(turn.text));
  assert.match(params.content[0].text, /subwake_reply.*r1/);
  assert.doesNotMatch(JSON.stringify(params), /private-token|channel-A/);
  await tick();
  await reply(turn);
  assert.equal(messages("ui/message").length, 1);
  await result("ui/message", {});
  assert.deepEqual(messages("subwake_ack")[0].params.arguments, {
    channel: privateMeta.channel, capability: privateMeta.capability, request_id: "r1", accepted: true
  });
  await result("subwake_ack", {});
  await tick();
  await reply(turn);
  assert.equal(messages("ui/message").length, 1);
  nodes.toggle.onclick();
  await result("subwake_pause", {});
  assert.equal(await tick(), 0);
});

test("unsupported hosts and missing private metadata stay disconnected", async () => {
  for (const options of [{ caps: {} }, { caps: { serverTools: {}, message: { image: {} } } },
    { caps: { message: { text: {} } } }, { meta: { channel: "x", title: "No capability" } }]) {
    const { nodes, outbound } = await card(options);
    assert.equal(nodes.toggle.disabled, true);
    nodes.toggle.onclick();
    assert.equal(outbound.length, 2);
  }
});

test("manual delivery is one click, with expiry and cancellation support", async () => {
  const { nodes, reply, result, messages, tick } = await card({ origin: "null" });
  nodes.manual.checked = true;
  nodes.toggle.onclick();
  await reply(turn);
  assert.equal(nodes.review.hidden, false);
  assert.equal(nodes.preview.textContent, turn.text);
  assert.equal(messages("ui/message").length, 0);
  await tick();
  await reply({ state: "idle", active_request_id: turn.request_id });
  assert.equal(nodes.review.hidden, false);
  await tick();
  await reply({ state: "idle" });
  assert.equal(nodes.review.hidden, true);
  nodes.approve.onclick();
  assert.equal(messages("ui/message").length, 0);
  await tick();
  await reply({ ...turn, request_id: "r2" });
  nodes.approve.onclick();
  nodes.approve.onclick();
  assert.equal(messages("ui/message").length, 1);
  await result("ui/message", { isError: true });
  assert.equal(messages("subwake_ack")[0].params.arguments.accepted, false);
  await result("subwake_ack", {});
  await result("subwake_pause", {});
  assert.match(nodes.status.textContent, /拒绝/);
});

test("refusing a message never calls the host's messaging API", async () => {
  const { nodes, reply, messages } = await card();
  nodes.manual.checked = true;
  nodes.toggle.onclick();
  await reply(turn);
  nodes.reject.onclick();
  assert.equal(messages("ui/message").length, 0);
  assert.equal(messages("subwake_ack")[0].params.arguments.accepted, false);
});

test("manual review replaces a cancelled request with its successor", async () => {
  const { nodes, reply, messages, tick } = await card();
  nodes.manual.checked = true;
  nodes.toggle.onclick();
  await reply(turn);
  await tick();
  await reply({ state: "pending", request_id: "r3", text: "新请求" });
  assert.equal(nodes.preview.textContent, "新请求");
  nodes.approve.onclick();
  assert.equal(messages("ui/message").length, 1);
  assert.match(messages("ui/message")[0].params.content[0].text, /^新请求[\s\S]+r3/);
});

test("a host timeout or lost receipt is never retried", async () => {
  for (const ackLost of [true, false]) {
    const { nodes, reply, result, tick, messages } = await card();
    nodes.toggle.onclick();
    await reply(turn);
    if (ackLost) await result("ui/message", {});
    await tick(ackLost ? 12000 : 120000);
    await result("subwake_pause", {});
    assert.match(nodes.status.textContent, /不会自动重发/);
    assert.equal(messages("subwake_ack").length, ackLost ? 1 : 0);
    nodes.toggle.onclick();
    await reply(turn);
    assert.equal(messages("ui/message").length, 1);
  }
});

test("pause releases a manual review before reopening for the next request", async () => {
  const { nodes, reply, result, messages } = await card();
  nodes.manual.checked = true;
  nodes.toggle.onclick();
  await reply(turn);
  nodes.toggle.onclick();
  assert.equal(nodes.review.hidden, true);
  assert.equal(nodes.toggle.disabled, true);
  assert.equal(messages("ui/message").length, 0);
  assert.deepEqual(messages("subwake_ack")[0].params.arguments, {
    channel: privateMeta.channel, capability: privateMeta.capability, request_id: "r1", accepted: false
  });
  await result("subwake_pause", {});
  assert.equal(nodes.toggle.disabled, true);
  await result("subwake_ack", {});
  assert.equal(nodes.toggle.disabled, false);
  assert.match(nodes.status.textContent, /未发送/);
  nodes.toggle.onclick();
  await reply({ ...turn, request_id: "r2", text: "新消息" });
  nodes.approve.onclick();
  await result("ui/message", {});
  assert.equal(messages("ui/message").length, 1);
  assert.equal(messages("subwake_ack")[1].params.arguments.request_id, "r2");
  assert.equal(messages("subwake_ack")[1].params.arguments.accepted, true);
});

test("pause preserves a delivery already submitted to the host", async () => {
  const { nodes, reply, result, messages } = await card();
  nodes.toggle.onclick();
  await reply(turn);
  nodes.toggle.onclick();
  await result("subwake_pause", {});
  assert.equal(messages("subwake_ack").length, 0);
  await result("ui/message", {});
  assert.equal(messages("subwake_ack").length, 1);
  assert.equal(messages("subwake_ack")[0].params.arguments.accepted, true);
  await result("subwake_ack", {});
  assert.equal(nodes.toggle.textContent, "开启");
  assert.match(nodes.status.textContent, /暂停/);
});

test("teardown and pause release a delayed claim without sending the prompt", async () => {
  for (const teardown of [false, true]) {
    const { nodes, reply, result, messages, deliver, outbound } = await card();
    nodes.toggle.onclick();
    if (teardown) {
      await deliver({ method: "ui/resource-teardown", id: 101, params: {} });
      assert.deepEqual(outbound.at(-1), { jsonrpc: "2.0", id: 101, result: {} });
    } else nodes.toggle.onclick();
    await reply(turn);
    await result("subwake_pause", {});
    assert.equal(messages("subwake_ack").length, 1);
    assert.equal(messages("subwake_ack")[0].params.arguments.accepted, false);
    await result("subwake_ack", {});
    assert.equal(messages("ui/message").length, 0);
    assert.equal(nodes.toggle.disabled, teardown);
  }
});
