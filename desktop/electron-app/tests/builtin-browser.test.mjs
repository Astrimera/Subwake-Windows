import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const {
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanScrollChunks,
  buildHumanTypingDelays,
} = require(path.join(appRoot, "electron", "humanTrajectory.cjs"));

const {
  createBuiltinBrowserManager,
  normalizeUrl,
  buildCleanUserAgent,
  resolveKeySpec,
  PARTITION_NAME,
  RUNTIME_FILENAME,
} = require(path.join(appRoot, "electron", "builtinBrowser.cjs"));

describe("electron/humanTrajectory.cjs", () => {
  it("generates a smooth curved human-like pointer path landing exactly on target", () => {
    const pts = buildHumanMousePath({
      fromX: 40,
      fromY: 80,
      toX: 760,
      toY: 520,
      viewportWidth: 1280,
      viewportHeight: 800,
      humanize: true,
    });
    assert.ok(pts.length >= 10, `expected smooth multi-step path, got ${pts.length}`);
    const last = pts[pts.length - 1];
    assert.equal(last.x, 760);
    assert.equal(last.y, 520);

    // Every point stays inside viewport and has non-negative timing
    let maxDevFromLine = 0;
    const dx = 760 - 40;
    const dy = 520 - 80;
    const lineLen = Math.hypot(dx, dy);
    for (const pt of pts) {
      assert.ok(pt.x >= 0 && pt.x <= 1279);
      assert.ok(pt.y >= 0 && pt.y <= 799);
      assert.ok(pt.delayMs >= 0);
      const dist = Math.abs(dy * pt.x - dx * pt.y + 760 * 80 - 520 * 40) / lineLen;
      if (dist > maxDevFromLine) maxDevFromLine = dist;
    }
    assert.ok(
      maxDevFromLine > 2,
      `expected natural curved arc off the straight chord, got max deviation ${maxDevFromLine}`
    );
  });

  it("jumps directly in 1 step when humanize=false", () => {
    const pts = buildHumanMousePath({
      fromX: 10,
      fromY: 20,
      toX: 400,
      toY: 300,
      viewportWidth: 1280,
      viewportHeight: 800,
      humanize: false,
    });
    assert.equal(pts.length, 1);
    assert.equal(pts[0].x, 400);
    assert.equal(pts[0].y, 300);
    assert.equal(pts[0].delayMs, 0);
  });

  it("generates smooth drag path without overshoot and exact landing", () => {
    const pts = buildHumanDragPath({
      fromX: 100,
      fromY: 200,
      toX: 500,
      toY: 200,
      viewportWidth: 1280,
      viewportHeight: 800,
      humanize: true,
    });
    assert.ok(pts.length >= 8);
    assert.equal(pts[pts.length - 1].x, 500);
    assert.equal(pts[pts.length - 1].y, 200);
    // Drag must not wildly overshoot past destination x
    const maxX = Math.max(...pts.map((p) => p.x));
    assert.ok(maxX <= 505, `unexpected drag overshoot: maxX=${maxX}`);
  });

  it("splits scroll deltas into smooth chunks whose exact sum equals target delta", () => {
    const chunks = buildHumanScrollChunks({
      deltaX: -120,
      deltaY: 640,
      smooth: true,
    });
    assert.ok(chunks.length >= 3);
    const sumX = chunks.reduce((acc, c) => acc + c.deltaX, 0);
    const sumY = chunks.reduce((acc, c) => acc + c.deltaY, 0);
    assert.equal(sumX, -120);
    assert.equal(sumY, 640);
  });

  it("produces per-codepoint typing delays with natural variation", () => {
    const text = "Hello Subwake! 你好";
    const delays = buildHumanTypingDelays(text, { humanize: true });
    assert.equal(delays.length, Array.from(text).length);
    assert.ok(delays.every((d) => Number.isFinite(d) && d >= 10 && d <= 400));
  });
});

describe("electron/builtinBrowser.cjs helpers and IPC contract", () => {
  it("normalizes URLs safely and rejects dangerous schemes", () => {
    assert.equal(normalizeUrl("example.com/path"), "https://example.com/path");
    assert.equal(normalizeUrl("localhost:3000/app"), "http://localhost:3000/app");
    assert.equal(normalizeUrl("127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(normalizeUrl("https://openai.com"), "https://openai.com");
    assert.equal(normalizeUrl(""), "about:blank");
    assert.throws(() => normalizeUrl("file:///C:/Windows/win.ini"));
    assert.throws(() => normalizeUrl("javascript:alert(1)"));
  });

  it("builds a clean Chrome user agent without Electron identifiers", () => {
    const ua = buildCleanUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) subwake-desktop/1.0.0 Chrome/136.0.0.0 Electron/45.2.1 Safari/537.36"
    );
    assert.ok(!/Electron\//i.test(ua));
    assert.ok(!/subwake-desktop\//i.test(ua));
    assert.match(ua, /Chrome\/136\.0\.0\.0/);
    assert.equal(PARTITION_NAME, "persist:subwake-browser");
    assert.equal(RUNTIME_FILENAME, "browser-runtime.json");
  });

  it("parses special keys and character keys accurately", () => {
    const enter = resolveKeySpec("Enter");
    assert.equal(enter.electronKey, "Return");
    assert.equal(enter.keyCode, 13);
    assert.equal(enter.code, "Enter");

    const letter = resolveKeySpec("r");
    assert.equal(letter.electronKey, "r");
    assert.equal(letter.code, "KeyR");
    assert.equal(letter.keyCode, 82);
  });

  it("wires trusted IPC handlers in main.cjs and exposes them in preload.cjs", () => {
    const mainSrc = fs.readFileSync(path.join(appRoot, "electron", "main.cjs"), "utf8");
    const preloadSrc = fs.readFileSync(path.join(appRoot, "electron", "preload.cjs"), "utf8");
    for (const channel of [
      "subwake:browser-open",
      "subwake:browser-status",
      "subwake:browser-action",
      "subwake:browser-set-viewport",
    ]) {
      const marker = `ipcMain.handle("${channel}"`;
      const idx = mainSrc.indexOf(marker);
      assert.ok(idx > -1, `main.cjs missing ipc handler ${channel}`);
      const snippet = mainSrc.slice(idx, idx + 220);
      assert.match(snippet, /assertTrustedSender\(event\)/, `${channel} must assertTrustedSender`);
      assert.ok(preloadSrc.includes(`"${channel}"`), `preload.cjs missing invoke for ${channel}`);
    }
    assert.ok(preloadSrc.includes('"subwake:browser-status"'));
    assert.ok(preloadSrc.includes('"subwake:browser-reveal"'));
    assert.ok(preloadSrc.includes("setBuiltinBrowserViewport"));
    assert.ok(preloadSrc.includes("onBuiltinBrowserReveal"));
    assert.ok(preloadSrc.includes("onBuiltinBrowserStatus"));
  });

  it("does not deadlock createTab/navigate when CDP enable hangs, isolates all input via CDP (never sendInputEvent), and detaches view when hidden", async () => {
    const { EventEmitter } = await import("node:events");
    let lastLoadedUrl = "";
    let sendInputEventCalls = 0;
    const cdpCommands = [];
    let attachedViews = 0;

    class FakeWebContents extends EventEmitter {
      constructor() {
        super();
        this._url = "";
        this._title = "";
        this._loading = false;
        this._destroyed = false;
        this._attached = false;
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => {
            this._attached = true;
          },
          detach: () => {
            this._attached = false;
          },
          isAttached: () => this._attached,
          // Simulate Electron hanging forever on CDP Network.enable / Runtime.enable / DOM.enable,
          // while Input.* commands execute normally.
          sendCommand: (method, params) => {
            cdpCommands.push({ method, params });
            if (method === "Network.enable" || method === "Runtime.enable" || method === "DOM.enable") {
              return new Promise(() => {});
            }
            return Promise.resolve({});
          },
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return "Mozilla/5.0 Chrome/136.0.0.0 Electron/45.0.0"; }
      setUserAgent() {}
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return this._loading; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return 1; }
      async loadURL(url) {
        lastLoadedUrl = url;
        this._url = url;
        this._title = url === "about:blank" ? "" : "Canvas Settings";
        this._loading = true;
        this.emit("did-start-loading");
        queueMicrotask(() => {
          this.emit("did-navigate");
          this.emit("dom-ready");
          this._loading = false;
          this.emit("did-finish-load");
          this.emit("did-stop-loading");
        });
      }
      async executeJavaScript(script) {
        if (String(script).includes("el.setSelectionRange")) {
          return true;
        }
        return {
          url: this._url,
          title: this._title,
          ready_state: "complete",
          viewport: { width: 1200, height: 800 },
          scroll: { x: 0, y: 0, max_x: 0, max_y: 0 },
          focused_ref: null,
          element_count: 0,
          elements: [],
          text: "Canvas Settings Page",
        };
      }
      sendInputEvent() {
        sendInputEventCalls += 1;
      }
      close() {
        this._destroyed = true;
        this.emit("destroyed");
      }
    }

    class FakeWebContentsView {
      constructor() {
        this.webContents = new FakeWebContents();
        this._bounds = { x: 0, y: 0, width: 0, height: 0 };
        this._visible = false;
      }
      setBounds(b) { this._bounds = b; }
      getBounds() { return { x: 0, y: 0, width: 0, height: 0 }; } // zero-height triggers fallback height
      setVisible(v) { this._visible = v; }
    }

    const fakeHostWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      contentView: {
        addChildView() { attachedViews += 1; },
        removeChildView() { attachedViews = Math.max(0, attachedViews - 1); },
      },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        WebContentsView: FakeWebContentsView,
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 Chrome/136.0.0.0 Electron/45.0.0",
            setUserAgent() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHostWin,
      onStatusChanged: () => {},
      onRevealRequested: () => {},
    });

    // 1. Navigate must succeed quickly even when CDP enable commands hang forever!
    const navRes = await mgr.runAction({
      action: "navigate",
      url: "https://jlhs.instructure.com/profile/settings",
      include_snapshot: true,
    });
    assert.equal(navRes.ok, true);
    assert.equal(lastLoadedUrl, "https://jlhs.instructure.com/profile/settings");
    assert.equal(navRes.snapshot?.text, "Canvas Settings Page");
    assert.equal(attachedViews, 0, "hidden viewport must not attach childView to host window");

    // 2. Showing viewport attaches view; hiding viewport detaches view cleanly
    mgr.setViewport({ visible: true, x: 700, y: 80, width: 540, height: 720 });
    assert.equal(attachedViews, 1);
    mgr.setViewport({ visible: false });
    assert.equal(attachedViews, 0);

    // 3. Move, click, scroll, fill (with clear=true), and Control+a must all route through CDP Input.*
    //    and NEVER call wc.sendInputEvent (which leaks Ctrl+A / focus to Subwake's main window).
    const moveRes = await mgr.runAction({ action: "move", x: 120, y: 120, humanize: false });
    assert.equal(moveRes.ok, true);
    const clickRes = await mgr.runAction({ action: "click", x: 120, y: 120, humanize: false });
    assert.equal(clickRes.ok, true);
    const fillRes = await mgr.runAction({ action: "fill", text: "hello@example.com", clear: true });
    assert.equal(fillRes.ok, true);
    const keyRes = await mgr.runAction({ action: "press_key", key: "Control+a" });
    assert.equal(keyRes.ok, true);

    assert.equal(sendInputEventCalls, 0, "AI browser actions must never call wc.sendInputEvent");
    assert.ok(cdpCommands.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed"));
    assert.ok(cdpCommands.some((c) => c.method === "Input.insertText" && c.params?.text === "hello@example.com"));
    assert.ok(
      cdpCommands.some(
        (c) =>
          c.method === "Input.dispatchKeyEvent" &&
          Array.isArray(c.params?.commands) &&
          c.params.commands.includes("selectAll")
      ),
      "Control+a should dispatch isolated CDP selectAll command"
    );

    // 4. Status returns immediately without waiting for action queue
    const status = await mgr.runAction({ action: "status" });
    assert.equal(status.ok, true);
    assert.equal(status.ai_busy, false);
    assert.equal(status.tab_count, 1);

    await mgr.shutdown();
  });
});
