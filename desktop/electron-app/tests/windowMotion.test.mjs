import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("../src/lib/windowMotion.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
);

// Advance simulated vsync and timeouts together, without OS timing assumptions.
function driver(refresh = 240) {
  let now = 0, index = 0, callbacks = 0;
  const timers = new Map(), frames = new Map();
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame(fn) { frames.set(++index, fn); return index; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn, delay) { timers.set(++index, { due: now + delay, fn }); return index; },
    clearTimeout(id) { timers.delete(id); },
  });
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset: {} }, hidden: false, focused: true,
    hasFocus() { return this.focused; },
  });
  const api = {};
  vm.runInNewContext(outputText, {
    exports: api, window, document, performance: { now: () => now },
    clearTimeout: window.clearTimeout,
  });
  return {
    ...api, window, document,
    callbacks: () => callbacks,
    pending: () => frames.size + timers.size,
    advance(seconds) {
      for (let i = 0; i < Math.round(seconds * refresh); ++i) {
        now += 1000 / refresh;
        for (const [id, t] of [...timers]) {
          if (t.due > now) continue;
          timers.delete(id);
          t.fn();
        }
        for (const [id, fn] of [...frames]) {
          frames.delete(id);
          ++callbacks;
          fn(now);
        }
      }
    },
  };
}

test("motion leaves reading mode on input and stops in an unfocused or natively hidden window", () => {
  const d = driver();
  let current;
  const detach = d.observeMotion(value => { current = value; });
  let stop = d.trackWindowMotion(false);
  assert.equal(current, "reading");
  d.window.dispatchEvent(new Event("pointermove"));
  assert.equal(current, "interactive");
  d.advance(1.7);
  d.window.dispatchEvent(new Event("keydown"));
  d.advance(1);
  assert.equal(current, "interactive");
  d.advance(1.6);
  assert.equal(current, "reading");
  d.document.focused = false;
  d.window.dispatchEvent(new Event("blur"));
  d.window.dispatchEvent(new Event("pointermove"));
  assert.equal(current, "background");
  d.document.hidden = true;
  d.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(current, "hidden");
  d.document.hidden = false;
  d.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(current, "background");
  stop();
  stop = d.trackWindowMotion(true);
  d.document.focused = true;
  d.window.dispatchEvent(new Event("focus"));
  d.window.dispatchEvent(new Event("wheel"));
  assert.equal(current, "hidden");
  assert.equal(d.pending(), 0);
  stop();
  stop = d.trackWindowMotion(false);
  assert.equal(current, "reading");
  d.window.dispatchEvent(new Event("keydown"));
  stop();
  detach();
  assert.equal(d.pending(), 0);
  assert.equal(d.document.documentElement.dataset.motion, undefined);
});

test("decorative clock caps actual paints across refresh rates and sleeps between them", () => {
  for (const hz of [60, 120, 144, 240]) {
    const d = driver(hz);
    for (const fps of [15, 20, 24, 30, 60]) {
      const elapsed = [];
      const before = d.callbacks();
      const rate = d.createEffectClock(dt => elapsed.push(dt));
      rate(fps);
      d.advance(2);
      rate(0);
      assert(Math.abs(elapsed.length - fps * 2) <= 1, JSON.stringify({ hz, fps, paints: elapsed.length }));
      assert(Math.abs(elapsed.reduce((a, b) => a + b, 0) - 2) < 0.1);
      if (hz === 240) assert(d.callbacks() - before < fps * 4 + 2);
      assert.equal(d.pending(), 0);
    }
  }
});

test("rapid rate changes, pausing during a paint and resuming cannot duplicate or fast-forward effects", () => {
  const d = driver();
  const elapsed = [];
  const rate = d.createEffectClock(dt => {
    elapsed.push(dt);
    if (elapsed.length === 1) rate(0);
    if (elapsed.length === 2) rate(30);
  });
  rate(60);
  d.advance(40);
  assert.equal(elapsed.length, 1);
  assert.equal(d.pending(), 0);
  for (const fps of [15, 60, 30, 0, 60, 24, 24]) rate(fps);
  assert.equal(d.pending(), 1);
  d.advance(1);
  assert(elapsed[1] < 0.02);
  assert(elapsed.length >= 30 && elapsed.length <= 33);
  rate(0);
  assert.equal(d.pending(), 0);
});
