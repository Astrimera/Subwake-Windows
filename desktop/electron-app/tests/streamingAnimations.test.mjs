import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const v1Adapters = await loadTsModule("src/lib/v1Adapters.ts");
const { createTailFollower, switchChatStyle } = await loadTsModule("src/lib/chatMotion.ts");

function readSource(relPath) {
  return fs.readFileSync(path.resolve(APP_ROOT, relPath), "utf8");
}

describe("reading position across chat styles", () => {
  function fixture() {
    const workspace = { dataset: { chatStyle: "minimal" } };
    const delta = () => workspace.dataset.chatStyle === "classic" ? 150 : 0;
    const viewport = {
      clientHeight: 600, scrollTop: 700,
      get scrollHeight() { return 2400 + delta(); },
      classList: { contains: () => false },
      getBoundingClientRect: () => ({ top: 50 }),
      querySelectorAll: () => [0, 1, 2].map((index) => ({
        getBoundingClientRect: () => {
          const top = 40 + index * (210 + delta()) - (viewport.scrollTop - 700);
          return { top, bottom: top + 195 };
        },
      })),
    };
    return { workspace, viewport };
  }

  it("preserves the visible block while reading history, including a round trip", () => {
    const { workspace, viewport } = fixture();
    switchChatStyle(workspace, viewport, "classic", false);
    assert.equal(viewport.scrollTop, 850);
    switchChatStyle(workspace, viewport, "minimal", false);
    assert.equal(viewport.scrollTop, 700);
  });

  it("goes to the new end immediately when following the latest message", () => {
    const { workspace, viewport } = fixture();
    switchChatStyle(workspace, viewport, "classic", true);
    assert.equal(viewport.scrollTop, viewport.scrollHeight);
  });
});

describe("chat tail motion", () => {
  function fixture() {
    let time = 0, id = 0;
    const callbacks = new Map();
    const el = { clientHeight: 600, scrollHeight: 1720, scrollTop: 1000 };
    const clock = {
      performance: { now: () => time },
      requestAnimationFrame(fn) { callbacks.set(++id, fn); return id; },
      cancelAnimationFrame(key) { callbacks.delete(key); },
    };
    const frame = (ms = 16) => {
      time += ms;
      assert.ok(callbacks.size <= 1, "at most one pending frame");
      for (const [key, fn] of [...callbacks]) {
        callbacks.delete(key);
        fn(time);
      }
    };
    const options = { enabled: true, reduce: false };
    const follower = createTailFollower(() => options.enabled ? el : null, () => options.reduce, clock);
    return { el, follower, frame, options, callbacks };
  }

  it("tracks changing line heights without restarting, reversing or overshooting", () => {
    for (const hz of [60, 120, 144]) {
      const { el, follower, frame, callbacks } = fixture();
      for (let i = 0; i < hz; i++) {
        const prev = el.scrollTop;
        if (i < hz / 2) {
          if (i % 5 === 0) el.scrollHeight += 24;
          follower.follow();
          follower.follow();
        }
        frame(1000 / hz);
        assert.ok(el.scrollTop >= prev && el.scrollTop <= el.scrollHeight - el.clientHeight);
        if (!i) assert.ok(el.scrollTop > prev && el.scrollTop < el.scrollHeight - el.clientHeight);
        assert.ok(follower.owns(el.scrollTop));
      }
      assert.equal(el.scrollTop, el.scrollHeight - el.clientHeight);
      assert.equal(callbacks.size, 0);
    }
  });

  it("gives control back immediately when reading history or switching chats", () => {
    const { el, follower, frame, options } = fixture();
    follower.follow();
    frame();
    follower.cancel();
    el.scrollTop -= 40;
    const pausedAt = el.scrollTop;
    assert.equal(follower.owns(pausedAt), false);
    frame();
    assert.equal(el.scrollTop, pausedAt);
    follower.follow();
    options.enabled = false;
    frame();
    assert.equal(el.scrollTop, pausedAt);
    options.enabled = true;
    follower.follow(true);
    follower.follow();
    frame();
    assert.equal(el.scrollTop, 1120);
  });

  it("snaps on reduced motion and long history jumps", () => {
    const { el, follower, frame, options, callbacks } = fixture();
    options.reduce = true;
    follower.follow();
    frame();
    assert.equal(el.scrollTop, 1120);
    options.reduce = false;
    el.scrollHeight += 5000;
    follower.follow();
    frame();
    assert.equal(el.scrollTop, 6120);
    assert.equal(callbacks.size, 0);
  });
});

describe("Streaming-to-persisted identity & animation regressions", () => {
  it("preserves identical stable_key across streaming -> settled -> persisted -> pruned so React never remounts or replays fly-in", () => {
    const run = { id: "run-1", state: "running" };
    const settledKeys = new Map();
    let deltas = {};

    // Step 0 live streaming
    deltas = v1Adapters.appendStreamingText(deltas, {
      runId: "run-1",
      chatId: "chat-1",
      step: 0,
      text: "Hello ",
      updatedAt: 1000,
    });
    deltas = v1Adapters.appendStreamingText(deltas, {
      runId: "run-1",
      chatId: "chat-1",
      step: 0,
      text: "world!",
      updatedAt: 1050,
    });

    const whileStreaming = v1Adapters.buildV1ConversationMessages({
      chatId: "chat-1",
      messages: [],
      inputs: [],
      filesById: new Map(),
      streamingDeltas: v1Adapters.selectActiveStreamingDeltas(deltas, run, "chat-1"),
      settledStreamKeysBySeq: settledKeys,
      activeRun: run,
      supervisor: true,
    });
    assert.equal(whileStreaming.length, 1);
    assert.equal(whileStreaming[0].id, "stream:run-1:0");
    assert.equal(whileStreaming[0].stable_key, "stream:run-1:0");
    assert.equal(whileStreaming[0].status, "streaming");

    // Step 0 completes (model.completed)
    const { next: afterSettle, settled } = v1Adapters.settleStreamingDeltaForRun(deltas, {
      runId: "run-1",
      step: 0,
      messageSeq: 42,
      isSilent: false,
      nowMs: 1100,
    });
    deltas = afterSettle;
    assert.ok(settled);
    assert.equal(settled.messageSeq, 42);
    assert.equal(settled.stableKey, "stream:run-1:0");
    settledKeys.set(settled.messageSeq, settled.stableKey);

    // Persisted msg:42 arrives via syncChatTimeline, then streaming delta is pruned
    const persistedMsg = {
      seq: 42,
      chat_id: "chat-1",
      run_id: "run-1",
      item: { type: "assistant", text: "Hello world!", calls: [] },
      created_at: 1105,
    };
    deltas = v1Adapters.pruneMaterializedStreamingDeltas(deltas, "chat-1", [persistedMsg], 1120);
    assert.deepEqual(Object.keys(deltas), []);

    const afterPersistedAndPruned = v1Adapters.buildV1ConversationMessages({
      chatId: "chat-1",
      messages: [persistedMsg],
      inputs: [],
      filesById: new Map(),
      streamingDeltas: v1Adapters.selectActiveStreamingDeltas(
        deltas,
        { id: "run-1", state: "succeeded" },
        "chat-1"
      ),
      settledStreamKeysBySeq: settledKeys,
      activeRun: { id: "run-1", state: "succeeded" },
      supervisor: true,
    });
    assert.equal(afterPersistedAndPruned.length, 1);
    assert.equal(afterPersistedAndPruned[0].id, "msg:42");
    assert.equal(
      afterPersistedAndPruned[0].stable_key,
      "stream:run-1:0",
      "persisted assistant bubble must keep the exact same stable_key as its streaming bubble"
    );
  });

  it("keeps settled step-0 bubble visible when step-1 model.started and model.delta arrive before syncChatTimeline", () => {
    const run = { id: "run-multi", state: "running" };
    const settledKeys = new Map();
    let deltas = {};

    // Step 0 streams and settles to seq 10
    deltas = v1Adapters.appendStreamingText(deltas, {
      runId: "run-multi",
      chatId: "chat-m",
      step: 0,
      text: "Checking the logs first.",
      updatedAt: 2000,
    });
    const res0 = v1Adapters.settleStreamingDeltaForRun(deltas, {
      runId: "run-multi",
      step: 0,
      messageSeq: 10,
      isSilent: false,
      nowMs: 2050,
    });
    deltas = res0.next;
    settledKeys.set(res0.settled.messageSeq, res0.settled.stableKey);

    // Step 1 starts (model.started calls clearUnsettledStreamingDeltasForRun) & streams before seq 10 syncs
    deltas = v1Adapters.clearUnsettledStreamingDeltasForRun(deltas, "run-multi");
    deltas = v1Adapters.appendStreamingText(deltas, {
      runId: "run-multi",
      chatId: "chat-m",
      step: 1,
      text: "Found the root cause.",
      updatedAt: 2100,
    });

    const beforeSync = v1Adapters.buildV1ConversationMessages({
      chatId: "chat-m",
      messages: [],
      inputs: [],
      filesById: new Map(),
      streamingDeltas: v1Adapters.selectActiveStreamingDeltas(deltas, run, "chat-m"),
      settledStreamKeysBySeq: settledKeys,
      activeRun: run,
      supervisor: true,
    });
    assert.equal(beforeSync.length, 2, "step 0 settled bubble must NOT vanish while step 1 streams");
    assert.equal(beforeSync[0].stable_key, "stream:run-multi:0");
    assert.equal(beforeSync[0].text, "Checking the logs first.");
    assert.equal(beforeSync[1].stable_key, "stream:run-multi:1");
    assert.equal(beforeSync[1].text, "Found the root cause.");

    // When seq 10 syncs, step 0 promotes in-place and step 1 continues uninterrupted
    const msg10 = {
      seq: 10,
      chat_id: "chat-m",
      run_id: "run-multi",
      item: { type: "assistant", text: "Checking the logs first.", calls: [] },
      created_at: 2055,
    };
    deltas = v1Adapters.pruneMaterializedStreamingDeltas(deltas, "chat-m", [msg10], 2150);
    assert.deepEqual(Object.keys(deltas), ["run-multi:1"]);

    const afterSeq10 = v1Adapters.buildV1ConversationMessages({
      chatId: "chat-m",
      messages: [msg10],
      inputs: [],
      filesById: new Map(),
      streamingDeltas: v1Adapters.selectActiveStreamingDeltas(deltas, run, "chat-m"),
      settledStreamKeysBySeq: settledKeys,
      activeRun: run,
      supervisor: true,
    });
    assert.equal(afterSeq10.length, 2);
    assert.equal(afterSeq10[0].id, "msg:10");
    assert.equal(afterSeq10[0].stable_key, "stream:run-multi:0");
    assert.equal(afterSeq10[1].id, "stream:run-multi:1");
    assert.equal(afterSeq10[1].stable_key, "stream:run-multi:1");
  });

  it("does not register a settled stable key for empty/whitespace-only deltas and clears all deltas on run cancellation", () => {
    let deltas = v1Adapters.appendStreamingText({}, {
      runId: "run-ws",
      chatId: "chat-1",
      step: 0,
      text: "   \n  ",
      updatedAt: 1000,
    });
    const res = v1Adapters.settleStreamingDeltaForRun(deltas, {
      runId: "run-ws",
      step: 0,
      messageSeq: 7,
      isSilent: false,
      nowMs: 1010,
    });
    assert.equal(res.settled, null);

    const cleared = v1Adapters.clearAllStreamingDeltasForRun(res.next, "run-ws");
    assert.deepEqual(Object.keys(cleared), []);
  });

  it("uses self-expiring one-shot entrance classes so keep-alive tab restores and streaming updates never replay animations", () => {
    const messageItemSrc = readSource("src/components/MessageItem.tsx");
    const chatWorkspaceSrc = readSource("src/components/ChatWorkspace.tsx");
    const inspectorSrc = readSource("src/components/RightInspector.tsx");
    const chatCss = readSource("src/styles/chat.css");
    const inspectorCss = readSource("src/styles/inspector.css");

    // MessageItem, ProcessGroupItem, and WaitingBubble clear entrance classes onAnimationEnd
    assert.match(messageItemSrc, /activeEnterAnim/);
    assert.match(messageItemSrc, /onAnimationEnd=\{activeEnterAnim \? handleEnterAnimEnd : undefined\}/);
    assert.match(messageItemSrc, /onAnimationEnd=\{entering \? handleEnterAnimEnd : undefined\}/);
    assert.match(messageItemSrc, /cy-waiting-bubble",\s*\n\s*entering && "is-entering"/);

    // ChatWorkspace stabilizes assistant stream keys, guards prepended history, delays ghost WaitingBubble, and observes stream growth
    assert.match(chatWorkspaceSrc, /block\.message\.stable_key/);
    assert.match(chatWorkspaceSrc, /maxSeenSeqByStreamRef/);
    assert.match(chatWorkspaceSrc, /new ResizeObserver/);
    assert.match(chatWorkspaceSrc, /tailFollower\.owns\(el\.scrollTop\)/);
    assert.match(chatWorkspaceSrc, /streamSwitching && "is-switching"/);

    // CSS animations are gated to transient classes rather than permanently attached
    assert.match(chatCss, /\.cy-chat-stream\.is-switching\s*\{\s*animation:/);
    assert.match(chatCss, /\.cy-waiting-bubble\.is-entering\s*\{\s*animation:/);
    assert.match(chatCss, /\.cy-msg-receipt-pill\.is-entering\s*\{\s*animation:/);
    assert.match(inspectorSrc, /data-menu-entering=\{menuEntering \? "true" : undefined\}/);
    assert.match(inspectorCss, /\.cy-inspector\[data-mode="normal"\]\[data-menu-entering="true"\]\s+\.cy-inspector-option/);
  });
});
