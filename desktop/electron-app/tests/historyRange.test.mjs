import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const modules = buildSync({
  stdin: {
    contents: `
      export * from "./historyRange";
      export { groupConversationMessages } from "./format";
      export { buildV1ConversationMessages } from "./v1Adapters";
    `,
    resolveDir: fileURLToPath(new URL("../src/lib/", import.meta.url)),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "node20",
});
const {
  blockSpan, messagePoint, pickEndpoint, selectedRange, positionInRange, updateHistoryActivity,
  groupConversationMessages, buildV1ConversationMessages,
} = await import("data:text/javascript;base64," + Buffer.from(modules.outputFiles[0].contents).toString("base64"));

const span = (low, high = low) => ({ start: { message: low }, end: { message: high } });
const build = (messages, inputs = []) => buildV1ConversationMessages({
  chatId: "chat", inputs, filesById: new Map(),
  messages: messages.map(([seq, item]) => ({ seq, chat_id: "chat", run_id: "r", item, created_at: seq })),
});

describe("MCP activity labels", () => {
  it("labels each routed call and result but keeps the wire name for tools", () => {
    const name = "mcp_abc123";
    const messages = build([
      [1, { type: "assistant", text: "", calls: [
        { id: "first", name, arguments: "{}" },
        { id: "second", name: "mcp_call", arguments: "{}" },
      ] }],
      [2, { type: "tool", call_id: "second", name: "mcp_call", output: {
        server: "Catalog", tool: "find", ok: false, result: { server: "spoof", isError: true },
      } }],
      [3, { type: "tool", call_id: "first", name, output: {
        server: "QA\nDocs", tool: "read", ok: true,
      } }],
    ]);
    assert.equal(messages[0].text, "MCP · QA Docs / read() · MCP · Catalog / find()");
    assert.equal(messages[1].text, "MCP · Catalog / find · ×");
    assert.equal(messages[2].text, "MCP · QA Docs / read · ok");
    assert.equal(messages[2].tool_name, name);
  });

  it("does not trust nested content or relabel unrelated tools in older messages", () => {
    const output = { ok: true, result: { server: "fake", tool: "fake" } };
    const messages = build([
      [1, { type: "tool", call_id: "a", name: "mcp_legacy", output }],
      [2, { type: "tool", call_id: "b", name: "read_file", output: output.result }],
    ]);
    assert.equal(messages[0].text, "mcp_legacy · ok");
    assert.equal(messages[1].text, "read_file");
  });
});

describe("inclusive chat history intervals", () => {
  it("uses both endpoints across gaps, supports reverse picks and resets on the third pick", () => {
    const first = pickEndpoint(null, span(1104));
    assert.deepEqual(selectedRange(first), { between: span(1104) });
    assert.equal(positionInRange(span(1104), selectedRange(first)), "single");
    const pair = pickEndpoint(first, span(2, 8));
    const range = selectedRange(pair);
    assert.deepEqual(range, { between: span(2, 1104) });
    assert.equal(positionInRange(span(2, 8), range), "first");
    assert.equal(positionInRange(span(500, 1010), range), "inside");
    assert.equal(positionInRange(span(1104), range), "last");
    assert.equal(positionInRange(span(1105), range), null);
    assert.equal(positionInRange(span(1), range), null);
    assert.deepEqual(pickEndpoint(pair, span(19)), { anchor: span(19) });
    assert.equal(selectedRange("all"), "all");
    assert.equal(positionInRange(span(5000, 5010), "all"), "inside");
    assert.deepEqual(pickEndpoint("all", span(12)), { anchor: span(12) });
  });

  it("selects collapsed calls and results while preserving the previous prose boundary", () => {
    const call = { id: "p", name: "update_plan", arguments: "{}" };
    const blocks = groupConversationMessages(build([
      [11, { type: "assistant", text: "keep me", calls: [call] }],
      [12, { type: "tool", name: call.name, call_id: call.id, output: { ok: true } }],
      [13, { type: "notice", text: "<reference_context_update>\n[active_plan]\nold" }],
      [14, { type: "assistant", text: "", calls: [{ ...call, id: "q" }] }],
      [15, { type: "tool", name: call.name, call_id: "q", output: { ok: true } }],
      [16, { type: "assistant", text: "reply", calls: [] }],
    ]));
    assert.deepEqual(blocks.map(blockSpan), [span(11), span(12, 15), span(16)]);
    assert.equal(blocks[1].messages.length, 4);
    assert.equal(positionInRange(blockSpan(blocks[0]), { between: blockSpan(blocks[1]) }), null);
  });

  it("places cancelled inputs inside the interval in durable acceptance order", () => {
    const receipt = {
      run_id: "run", state: "closed", user_authored: true, accepted_after: 12, created_at: 3000,
      item: { type: "user", text: "cancelled", files: [] },
    };
    const messages = build([
      [12, { type: "user", text: "before", files: [] }],
      [18, { type: "assistant", text: "after", calls: [] }],
    ], [
      { ...receipt, seq: 5, request_id: "second" },
      { ...receipt, seq: 4, request_id: "first" },
    ]);
    const points = messages.map(messagePoint);
    assert.deepEqual(points, [
      { message: 12 }, { input: { seq: 4, after: 12 } }, { input: { seq: 5, after: 12 } }, { message: 18 },
    ]);
    const blocks = groupConversationMessages(messages).map(blockSpan);
    const range = selectedRange(pickEndpoint(pickEndpoint(null, blocks[2]), blocks[0]));
    assert.equal(positionInRange(blocks[1], range), "inside");
    assert.equal(positionInRange(blocks[3], range), null);
  });

  it("hides and restores only linked tool activity without replaying it", () => {
    const rows = [1, 2, 3, 4].map(seq => ({ seq, session_id: seq === 3 ? "other" : "here" }));
    const visible = items => items.filter(r => !r.hidden_by_history).map(r => r.seq);
    const removed = updateHistoryActivity(rows, "here", { seqs: [2, 3], hidden: true });
    assert.deepEqual(visible(removed), [1, 3, 4]);
    const restored = updateHistoryActivity(removed, "here", { seqs: [2], hidden: false });
    assert.deepEqual(visible(restored), [1, 2, 3, 4]);
    assert.deepEqual(visible(updateHistoryActivity(rows, "here", undefined)), [3]);
  });

  it("does not turn a draft, pending receipt, stream or invalid sequence into a deletion endpoint", () => {
    for (const message of [{}, { seq: -1 }, { seq: 1.1 }, { seq: 1, streaming: true },
      { input_state: "closed", input_seq: 10 }, { input_state: "pending", input_seq: 7, accepted_after: 4 }]) {
      assert.equal(messagePoint(message), null);
    }
    assert.deepEqual(messagePoint({ seq: 24, input_seq: 2, input_state: "applied" }), { message: 24 });
    assert.equal(blockSpan({ kind: "process", messages: [] }), null);
  });
});
