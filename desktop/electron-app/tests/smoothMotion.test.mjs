import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import vm from "node:vm";
import ts from "typescript";

function load(name, env = {}) {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  );
  const api = {};
  vm.runInNewContext(outputText, { ...env, exports: api });
  return api;
}

function motionDriver() {
  class ClassList extends Set {
    contains(name) { return this.has(name); }
  }
  const preference = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { innerWidth: 1200, matchMedia: () => preference });
  const root = {
    dataset: { theme: "light" },
    hasAttribute(name) { return name === "data-smooth-keyboard" && "smoothKeyboard" in this.dataset; },
  };
  const document = {
    documentElement: root, hidden: false, body: { classList: new ClassList() }, querySelector: () => null,
  };
  let resize;
  class ResizeObserver {
    constructor(fn) { resize = width => fn([{ contentRect: { x: 0, width } }]); }
    observe() {}
    disconnect() { resize = undefined; }
  }
  function part(name, top = 0) {
    return {
      classList: new ClassList([name]), clientHeight: 18, clientWidth: 100, translate: "none",
      getBoundingClientRect: () => ({ top }),
      animate(frames, timing) {
        this.last = { frames, timing, cancelled: false, cancel() { this.cancelled = true; } };
        return this.last;
      },
    };
  }
  const getComputedStyle = node => ({ translate: node.translate, getPropertyValue: () => "ease" });
  const api = load("smoothMotion", { window, document, ResizeObserver, getComputedStyle });
  return { api, root, document, window, preference, part, resize: width => resize?.(width) };
}

it("makes the option discoverable in Motion in both languages", () => {
  const { settingsShortcuts } = load("settingsSearch");
  for (const dev of [true, false]) {
    const row = settingsShortcuts(key => key, dev).find(item => item.label === "settings.superSmoothLabel");
    assert.equal(row.target.section, "motion");
    assert.equal(row.target.anchor, "smooth");
    assert.match(row.keywords, /丝滑.*smooth/);
  }
});

it("applies motion only when opted in and immediately cancels on shortcuts or reduced motion", () => {
  const { api, window, root, preference, document, part } = motionDriver();
  const panel = part("settings");
  assert.equal(api.canSmoothMotion(), false);
  const dispose = api.enableSmoothMotion();
  assert.equal(root.dataset.superSmooth, "on");
  api.revealSection(panel);
  const first = panel.last;
  window.dispatchEvent(Object.assign(new Event("keydown"), { key: "k", ctrlKey: true }));
  assert.equal(first.cancelled, true);
  assert.equal(api.canSmoothMotion(), false);
  window.dispatchEvent(new Event("pointerdown"));
  api.revealSection(panel);
  assert.notEqual(first, panel.last);
  preference.matches = true;
  preference.dispatchEvent(new Event("change"));
  assert.equal(panel.last.cancelled, true);
  assert.equal(api.canSmoothMotion(), false);
  preference.matches = false;
  document.hidden = true;
  assert.equal(api.canSmoothMotion(), false);
  document.hidden = false;
  dispose();
  assert.equal(api.canSmoothMotion(), false);
  assert.equal(root.dataset.superSmooth, undefined);
});

it("keeps the chat and title aligned on reversal without tweening a drag or window resize", () => {
  const { api, document, window, resize, part } = motionDriver();
  const dispose = api.enableSmoothMotion();
  const title = part("cy-chat-header-left");
  const stream = part("cy-chat-scroll-wrap");
  const compose = part("cy-composer-dock-inner");
  let left = 300;
  const disconnect = api.followChatCenter({
    getBoundingClientRect: () => ({ left, right: 1100 }),
    querySelectorAll: () => [title, stream, compose],
  });
  resize(800);
  assert.equal(stream.last, undefined);
  left = 50;
  resize(1050);
  assert.equal(title.last.frames[0].translate, "250px");
  assert.equal(stream.last.frames[0].translate, "125px");
  assert.equal(compose.last.frames[0].translate, "125px");
  const first = stream.last;
  stream.translate = compose.translate = "40px";
  title.translate = "80px";
  left = 300;
  resize(800);
  assert.equal(first.cancelled, true);
  assert.equal(stream.last.frames[0].translate, "-85px");
  assert.equal(title.last.frames[0].translate, "-170px");
  const reversed = stream.last;
  document.body.classList.add("cy-is-resizing");
  left = 320;
  resize(780);
  assert.equal(reversed.cancelled, true);
  document.body.classList.clear();
  window.innerWidth = 1300;
  left = 310;
  resize(790);
  assert.equal(stream.last, reversed);
  disconnect();
  dispose();
});

it("moves only the reading column when the inspector reserves space inside the chat", () => {
  const { api, part, resize } = motionDriver();
  const dispose = api.enableSmoothMotion();
  const actions = part("cy-chat-header-actions");
  const stream = part("cy-chat-scroll-wrap");
  const composer = part("cy-composer-dock-inner");
  const disconnect = api.followChatCenter({
    getBoundingClientRect: () => ({ left: 100, right: 1100 }),
    querySelectorAll: () => [actions, stream, composer],
  });
  resize(1000);
  resize(596);
  assert.equal(actions.last, undefined);
  assert.equal(stream.last.frames[0].translate, "202px");
  assert.equal(composer.last.frames[0].translate, "202px");
  resize(1000);
  assert.equal(actions.last, undefined);
  assert.equal(stream.last.frames[0].translate, "-202px");
  disconnect();
  dispose();
});

it("only allows the most recent outgoing page to fade, even before the next frame", () => {
  const { api, document, preference } = motionDriver();
  const dispose = api.enableSmoothMotion();
  const pages = { quick: { dataset: {} }, skills: { dataset: {} } };
  document.querySelector = selector => pages[selector.match(/data-room-screen="(\w+)"/)[1]];
  const first = api.allowPageExit("quick");
  assert.equal(pages.quick.dataset.smoothExit, "");
  first();
  const second = api.allowPageExit("skills");
  assert.equal(pages.quick.dataset.smoothExit, undefined);
  assert.equal(pages.skills.dataset.smoothExit, "");
  second();
  assert.equal(pages.skills.dataset.smoothExit, undefined);
  assert.equal(api.allowPageExit("browser"), undefined);
  preference.matches = true;
  assert.equal(api.allowPageExit("quick"), undefined);
  assert.equal(pages.quick.dataset.smoothExit, undefined);
  dispose();
});

it("does not allow a skipped theme snapshot to overwrite a newer selection", () => {
  const { api, root, document } = motionDriver();
  const dispose = api.enableSmoothMotion();
  let callback;
  document.startViewTransition = fn => {
    callback = fn;
    return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition() {} };
  };
  const cancel = api.applyThemeChange("dark", () => { root.dataset.theme = "dark"; });
  cancel();
  api.applyThemeChange("light", () => { root.dataset.theme = "light"; });
  callback();
  assert.equal(root.dataset.theme, "light");
  dispose();
});
