import { it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: {
    contents: `
      export * from "./chatTimeline";
      export * from "./chatMotion";
      export { buildV1ConversationMessages } from "./v1Adapters";
      export { v1Api, loadChatExport } from "./v1Client";
    `,
    resolveDir: fileURLToPath(new URL("../src/lib/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "node20",
});
const {
  createTimelineCache, loadTimelinePage, mergeTimelinePage, buildV1ConversationMessages,
  captureHistoryAnchor, chatReplySignature, v1Api, loadChatExport,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function fixture(count) {
  const messages = Array.from({ length: count }, (_, i) => ({
    seq: 1 + i * 5, chat_id: "chat", run_id: "run", created_at: i * 1000,
    item: { type: "user", text: "row-" + i, files: ["file-" + i] },
  }));
  const inputs = messages.map(({ seq, item, created_at }, i) => ({
    seq: 17 + i * 11, run_id: "run", request_id: "req-" + i, user_authored: false,
    item, created_at, message_seq: seq, state: "applied",
  }));
  const files = messages.map(({ item }, i) => ({
    id: item.files[0], name: i + ".png", media_type: "image/png", bytes: 50,
  }));
  function slice(rows, { before, after, limit }) {
    return after == null
      ? rows.filter(row => before == null || row.seq < before).slice(-limit)
      : rows.filter(row => row.seq > after).slice(0, limit);
  }
  const requests = [];
  const api = {
    async getChatMessages(id, options) {
      assert.equal(id, "chat");
      const page = slice(messages, options);
      const ids = new Set(page.flatMap(m => m.item.files ?? []));
      return { messages: page, files: options.include_detail ? files.filter(f => ids.has(f.id)) : [] };
    },
    async getChatInputs(id, options) {
      assert.equal(id, "chat");
      requests.push(options);
      return { inputs: slice(inputs, options) };
    },
    async listChatFiles(id, { cursor, limit }) {
      const start = Number(cursor || 0);
      return { files: files.slice(start, start + limit),
        next_cursor: start + limit < files.length ? String(start + limit) : null };
    },
  };
  return { messages, inputs, files, requests, api };
}

async function read(entry, api, direction) {
  const page = await loadTimelinePage(api, "chat", direction, entry.data, entry.controller.signal);
  entry.data = mergeTimelinePage(entry.data, page);
  return page;
}

it("drops the full paged cache and old cursors when a snapshot advances history before the undo response", async () => {
  const { messages, inputs, api } = fixture(600);
  const cache = createTimelineCache();
  const original = cache.get("chat", 3);
  await read(original, api, "head");
  await read(original, api, "older");
  assert.equal(original.data.messages.length, 600);
  assert.equal(original.data.hasOlder, false);
  const other = cache.get("other", 3);
  const late = loadTimelinePage(api, "chat", "tail", original.data, original.controller.signal);
  const deleted = messages.splice(29, 1)[0];
  inputs.splice(29, 1);
  assert.equal(cache.get("chat", 4).revision, 3);
  assert.equal(cache.invalidate("chat", 4), true);
  assert.equal(cache.invalidate("chat", 4), false);
  assert.equal(cache.invalidate("chat", 2), false);
  await assert.rejects(late, { name: "AbortError" });
  assert.equal(other.controller.signal.aborted, false);
  const current = cache.refresh("chat");
  assert.deepEqual(current.data.messages, []);
  assert.deepEqual(current.data.inputs, []);
  await read(current, api, "head");
  assert.equal(current.data.messages.length, 300);
  assert.equal(current.data.hasOlder, true);
  await read(current, api, "older");
  assert.equal(current.data.messages.length, 599);
  assert.equal(current.data.messages.some(m => m.seq === deleted.seq), false);
  assert.equal(current.data.inputs.some(i => i.message_seq === deleted.seq), false);
});

it("uses the receipt cursor for 201 internal inputs and keeps all 201 images on the page and in export", async t => {
  const { api, requests } = fixture(201);
  const entry = createTimelineCache().get("chat");
  const page = await read(entry, api, "head");
  assert.deepEqual(requests.map(r => r.before), [undefined, 28]);
  for (const [key, fn] of Object.entries(api)) t.mock.method(v1Api, key, fn);
  const live = { ...entry.data, chatId: "chat", filesById: new Map(page.files.map(f => [f.id, f])) };
  for (const source of [live, await loadChatExport("chat")]) {
    assert.deepEqual(buildV1ConversationMessages({ ...source, supervisor: true }), []);
    const quick = buildV1ConversationMessages({ ...source, supervisor: false });
    assert.equal(quick.length, 201);
    assert.equal(quick[0].attachments[0].kind, "image");
    assert.equal(quick.at(-1).attachments[0].name, "200.png");
  }
});

it("merges older authors, incremental receipt transitions and detailed images in either completion order", async () => {
  const { api, inputs, messages } = fixture(606);
  inputs[5].user_authored = true;
  const newest = messages.pop();
  const applied = inputs.pop();
  inputs.push({ ...applied, state: "pending", message_seq: null, user_authored: true });
  const cache = createTimelineCache();
  const entry = cache.get("chat");
  const head = await read(entry, api, "head");
  assert.equal(entry.data.inputs.length, 400);
  const oldPage = await loadTimelinePage(api, "chat", "older", entry.data, entry.controller.signal);
  messages.push(newest);
  inputs[inputs.length - 1] = { ...applied, user_authored: true };
  const tail = await loadTimelinePage(api, "chat", "tail", entry.data, entry.controller.signal);
  assert.equal(tail.files[0].name, "605.png");
  const filesById = new Map([...head.files, ...oldPage.files, ...tail.files].map(f => [f.id, f]));
  for (const [first, second] of [[oldPage, tail], [tail, oldPage]]) {
    const data = mergeTimelinePage(mergeTimelinePage(entry.data, first), second);
    assert.equal(data.inputs.at(-1).state, "applied");
    const rendered = buildV1ConversationMessages({ ...data, chatId: "chat", supervisor: true, filesById });
    assert.deepEqual(rendered.map(m => m.attachments[0].name), ["5.png", "605.png"]);
  }
  entry.data = mergeTimelinePage(mergeTimelinePage(entry.data, oldPage), tail);
  const refreshed = cache.refresh("chat");
  await read(refreshed, api, "head");
  assert.equal(refreshed.data.messages[0].seq, messages[5].seq);
  assert.equal(refreshed.data.inputs.find(i => i.message_seq === messages[5].seq).user_authored, true);
  assert.equal(refreshed.data.inputs.at(-1).state, "applied");
});

it("rejects a stale older page after reselecting a chat and fails on repeated cursors", async () => {
  const { api } = fixture(402);
  const cache = createTimelineCache();
  const entry = cache.get("chat");
  await read(entry, api, "head");
  const old = loadTimelinePage(api, "chat", "older", entry.data, entry.controller.signal);
  const reselected = cache.refresh("chat");
  await assert.rejects(old, { name: "AbortError" });
  assert.equal(reselected.data.messages.length, 300);
  const stuck = { ...api, getChatMessages: (id, opts) => api.getChatMessages(id, { ...opts, before: undefined }) };
  await assert.rejects(read(reselected, stuck, "older"), /history cursor/);
  const inputsStuck = { ...api, getChatInputs: (id, opts) => api.getChatInputs(id, { ...opts, before: undefined }) };
  await assert.rejects(read(createTimelineCache().get("chat"), inputsStuck, "head"), /input cursor/);
});

it("backfills the author of a queued instruction accepted before the loaded receipt window", async () => {
  const { messages, inputs, api } = fixture(501);
  const early = messages.shift();
  inputs[0] = { ...inputs[0], message_seq: null, state: "pending" };
  const entry = createTimelineCache().get("chat");
  await read(entry, api, "head");
  assert.equal(entry.data.inputs.length, 400);
  const seq = messages.at(-1).seq + 12;
  messages.push({ ...early, seq });
  inputs[0] = { ...inputs[0], message_seq: seq, state: "applied" };
  await read(entry, api, "tail");
  assert.equal(entry.data.inputs[0].message_seq, seq);
  assert.deepEqual(buildV1ConversationMessages({
    ...entry.data, chatId: "chat", filesById: new Map(), supervisor: true,
  }), []);
});

it("retains the file details on automatically prefetched pages of a dense tool log", async () => {
  const { messages, inputs, api } = fixture(601);
  inputs.splice(1);
  for (const row of messages.slice(1)) row.item = { type: "notice", text: "step" };
  const entry = createTimelineCache().get("chat");
  const page = await read(entry, api, "head");
  assert.equal(page.messages.length, 601);
  assert.deepEqual(page.files.map(file => file.name), ["0.png"]);
  assert.equal(entry.data.hasOlder, false);
});

it("allows paging through a gap after a long absence, even when the prior cache was complete", async () => {
  const { api, messages, inputs } = fixture(705);
  const cache = createTimelineCache();
  const entry = cache.get("chat");
  const newRows = messages.splice(100);
  const newInputs = inputs.splice(100);
  await read(entry, api, "head");
  assert.equal(entry.data.hasOlder, false);
  messages.push(...newRows);
  inputs.push(...newInputs);
  const current = cache.refresh("chat");
  await read(current, api, "head");
  assert.equal(current.data.hasOlder, true);
  await read(current, api, "older");
  await read(current, api, "older");
  assert.deepEqual(current.data.messages.map(m => m.seq), messages.map(m => m.seq));
  assert.equal(current.data.hasOlder, false);
});

it("does not flag a prepend as a reply and restores only the added height above the visible block", () => {
  const last = { id: "msg:9", role: "assistant", text: "AB" };
  assert.equal(chatReplySignature([last]), chatReplySignature([{ id: "msg:3" }, last]));
  assert.notEqual(chatReplySignature([last]), chatReplySignature([{ ...last, text: "AC" }]));
  assert.notEqual(chatReplySignature([last]), chatReplySignature([{ ...last, id: "msg:10" }]));
  let inserted = 0;
  const viewport = {
    scrollTop: 80, scrollHeight: 1000, getBoundingClientRect: () => ({ top: 10 }),
    contains: () => true,
    querySelectorAll: () => [{ getBoundingClientRect: () => ({
      top: 110 + inserted - viewport.scrollTop, bottom: 180 + inserted - viewport.scrollTop,
    }) }],
  };
  const restore = captureHistoryAnchor(viewport);
  inserted = 500;
  viewport.scrollHeight += inserted + 50;
  restore();
  assert.equal(viewport.scrollTop, 580);
  restore(); // Native anchoring has already compensated.
  assert.equal(viewport.scrollTop, 580);
});
