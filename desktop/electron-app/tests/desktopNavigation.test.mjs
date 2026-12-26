import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import vm from "node:vm";

function load(name, globals = {}) {
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL("../src/lib/" + name + ".ts", import.meta.url))],
    bundle: true, format: "cjs", platform: "node", write: false,
  });
  const output = { exports: {} };
  vm.runInNewContext(result.outputFiles[0].text, { module: output, ...globals });
  return output.exports;
}

it("settings search resolves bilingual shortcuts and respects hidden developer options", () => {
  const { findSettings, settingsShortcuts } = load("settingsSearch");
  const items = settingsShortcuts(key => key, false);
  for (const [term, anchor] of [
    ["气泡", "chat-style"], ["主题色", "accent"], ["accent", "accent"],
    ["  ＣＨＡＴＧＰＴ   quota ", "subscription"], ["额度", "subscription"],
    ["默认模型", "chat-default"], ["default chat model", "chat-default"], ["smooth", "smooth"],
    ["自动监督", "supervision"], ["托盘", "tray"],
  ]) assert.equal(findSettings(items, term)[0]?.target.anchor, anchor, term);
  for (const [section, anchors] of Object.entries({
    subscription: ["subscription"], services: ["providers"], models: ["api"],
    modelDefaults: ["preference", "chat-default", "summary"],
    general: ["language", "tray", "notification"], appearance: ["theme", "accent", "scale"],
    chat: ["chat-style", "density", "coordinator"], motion: ["smooth", "snow", "room"],
    shortcuts: ["shortcuts"], updates: ["updates"], imports: ["imports"], developer: ["developer"], config: ["config"],
  })) {
    for (const anchor of anchors) {
      assert.equal(items.find(item => item.target.anchor === anchor)?.target.section, section, anchor);
    }
  }
  assert.equal(findSettings(items, "   ").length, 0);
  assert.equal(findSettings(items, "no-such-setting").length, 0);
  assert.equal(findSettings(items, "prompt injection")[0].target.anchor, "developer");
  const advanced = settingsShortcuts(key => key, true);
  assert.equal(findSettings(advanced, "prompt injection")[0].target.section, "prompts");
});

it("kept-alive views share one IPC listener and unsubscribe independently", () => {
  const sources = new Set();
  const errors = [];
  const { desktopBridge: bridge } = load("ipc", {
    window: { subwake: { onV1Event(fn) { sources.add(fn); return () => sources.delete(fn); } } },
    console: { error: (...args) => errors.push(args) },
  });
  const send = seq => { for (const emit of sources) emit({ seq }); };
  const got = [];
  const listener = evt => got.push(evt.seq);
  const unsubscribe = Array.from({ length: 17 }, () => bridge.onV1Event(listener));
  assert.equal(sources.size, 1);
  send(1);
  assert.equal(got.length, 17);
  unsubscribe[0]();
  unsubscribe[0]();
  send(2);
  assert.equal(got.length, 33);
  for (const stop of unsubscribe) stop();
  assert.equal(sources.size, 0);
  const faulty = bridge.onV1Event(() => { throw Error("panel"); });
  const stop = bridge.onV1Event(listener);
  send(3);
  assert.equal(errors.length, 1);
  assert.equal(got.at(-1), 3);
  faulty();
  stop();
  assert.equal(sources.size, 0);
});

it("shares the stream status listener and detaches it when the last panel leaves", () => {
  const sources = new Set();
  const { desktopBridge: bridge } = load("ipc", {
    window: { subwake: { onV1StreamStatus(fn) { sources.add(fn); return () => sources.delete(fn); } } },
  });
  const got = [];
  const stop = Array.from({ length: 24 }, () => bridge.onV1StreamStatus(e => got.push(e.state)));
  assert.equal(sources.size, 1);
  for (const emit of sources) emit({ state: "reconnecting" });
  assert.equal(got.length, 24);
  stop[0]();
  stop[0]();
  for (const emit of sources) emit({ state: "connected" });
  assert.equal(got.filter(s => s === "connected").length, 23);
  for (const detach of stop) detach();
  assert.equal(sources.size, 0);
});

it("in-chat search wraps through each occurrence without expanding the index per character", () => {
  const { indexChatMatches } = load("chatSearch");
  const message = (id, text) => ({ kind: "message", message: { id, text } });
  const matches = indexChatMatches([[message("a", "月光 **月光**")], [message("b", "月光")]], "月光");
  assert.equal(matches.total, 3);
  assert.deepEqual([...matches.ids], ["a", "b"]);
  assert.equal(matches.at(1).activeId, "a");
  assert.equal(matches.at(1).occurrence, 1);
  assert.equal(matches.at(3).occurrence, 0);
  assert.equal(matches.at(-1).activeId, "b");
  const large = indexChatMatches([[message("large", "a".repeat(100000))]], "a");
  assert.equal(large.ids.size, 1);
  assert.equal(large.at(-1).occurrence, 99999);
  assert.equal(indexChatMatches([[message("empty", "xyz")]], "").at(0).activeId, null);
});

it("Tab wraps inside the active modal, skipping disabled and invisible controls", () => {
  const document = {
    activeElement: null,
    querySelector: () => ({ querySelectorAll: () => controls }),
  };
  const makeControl = (disabled = false, hidden = false) => ({
    tabIndex: 0, matches: () => disabled, closest: () => null,
    checkVisibility: () => !hidden, focus() { document.activeElement = this; },
  });
  const controls = [makeControl(), makeControl(true), makeControl(), makeControl(false, true)];
  const { loopDialogTab } = load("dialogFocus", { document, process: { env: { NODE_ENV: "production" } } });
  let prevented = 0;
  const tab = (shiftKey) => loopDialogTab({ key: "Tab", shiftKey, preventDefault: () => prevented++ });
  const [first, , last] = controls;
  first.focus();
  tab(false);
  assert.equal(prevented, 0, "keep normal tab order away from the edge");
  tab(true);
  assert.equal(document.activeElement, last);
  tab(false);
  assert.equal(document.activeElement, first);
  document.activeElement = null;
  tab(false);
  assert.equal(document.activeElement, first);
  assert.equal(prevented, 3);
});

it("Find creates a precise range for inline markup and literal punctuation", () => {
  const parts = ["x + y, ", "x ", "+", " y", " after"].map(data => ({
    data, length: data.length, parentElement: { closest: () => null },
  }));
  const document = {
    createTreeWalker() {
      let position = 0;
      return { nextNode: () => parts[position++] ?? null };
    },
    createRange: () => ({
      setStart(node, offset) { this.start = [parts.indexOf(node), offset]; },
      setEnd(node, offset) { this.end = [parts.indexOf(node), offset]; },
    }),
  };
  const { chatMatchRange } = load("chatSearch", { document, NodeFilter: { SHOW_TEXT: 4 } });
  const block = { querySelector: () => ({}) };
  const hit = chatMatchRange(block, "x + y", 1);
  assert.deepEqual(hit.start, [1, 0]);
  assert.deepEqual(hit.end, [3, 2]);
  assert.equal(chatMatchRange(block, "x + y", 2), null);
});

it("chat cards use the newest visible text from the hovered conversation only", () => {
  const { latestPreview } = load("chatPreview");
  const row = (seq, item, chat_id = "local") => ({ seq, chat_id, item });
  const items = [
    row(4, { type: "assistant", text: "### Update\n**Done** [report](file:///example)" }),
    row(9, { type: "assistant", text: "other" }, "different"),
    row(2, { type: "user", text: "question", injected_prefix: "hidden" }),
    row(5, { type: "tool", output: "internal" }),
    row(6, { type: "notice", text: "internal" }),
    row(7, { type: "assistant", text: " ", calls: [{ arguments: "hidden" }] }),
  ];
  assert.equal(latestPreview(items, "local"), "Update Done report");
  assert.equal(latestPreview(items, "missing"), "");
  assert.equal(latestPreview([row(8, { type: "user", text: "x".repeat(5000) })], "local").length, 240);
});

it("chat card timestamps accept both local seconds and connected milliseconds", () => {
  const { previewTimestamp } = load("chatPreview");
  assert.equal(previewTimestamp(1750000000), 1750000000000);
  assert.equal(previewTimestamp(1750000000000), 1750000000000);
  for (const invalid of [0, -1, NaN, Infinity, 1e20]) assert.equal(previewTimestamp(invalid), 0);
});
