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
  pickHumanPointInRect,
  sampleHumanClickTimings,
  humanVelocityProgress,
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

  it("uses an asymmetric human velocity profile (early peak acceleration, extended homing tail)", () => {
    const dt = 0.01;
    let peakT = 0;
    let peakV = -1;
    for (let i = 1; i < 100; i += 1) {
      const t = i * dt;
      const v = (humanVelocityProgress(t + dt * 0.5, 1.35) - humanVelocityProgress(t - dt * 0.5, 1.35)) / dt;
      if (v > peakV) {
        peakV = v;
        peakT = t;
      }
    }
    assert.ok(peakT > 0.25 && peakT < 0.46, `expected early human speed peak (<0.46), got t=${peakT}`);
    assert.equal(humanVelocityProgress(0, 1.35), 0);
    assert.equal(humanVelocityProgress(1, 1.35), 1);
  });

  it("scales duration by Fitts's Law (smaller targets take longer than large targets)", () => {
    let smallTotal = 0;
    let largeTotal = 0;
    const trials = 12;
    for (let s = 1; s <= trials; s += 1) {
      const pSmall = buildHumanMousePath({
        fromX: 80,
        fromY: 120,
        toX: 780,
        toY: 520,
        targetWidth: 14,
        targetHeight: 14,
        seed: 1000 + s,
      });
      const pLarge = buildHumanMousePath({
        fromX: 80,
        fromY: 120,
        toX: 780,
        toY: 520,
        targetWidth: 180,
        targetHeight: 120,
        seed: 1000 + s,
      });
      smallTotal += pSmall.reduce((acc, p) => acc + p.delayMs, 0);
      largeTotal += pLarge.reduce((acc, p) => acc + p.delayMs, 0);
    }
    assert.ok(
      smallTotal > largeTotal,
      `expected smaller target to take longer under Fitts's Law: small=${smallTotal}ms vs large=${largeTotal}ms`
    );
  });

  it("blends departure direction smoothly from prevAngle and avoids white-noise reversals", () => {
    const pts = buildHumanMousePath({
      fromX: 200,
      fromY: 400,
      toX: 760,
      toY: 400,
      prevAngle: -Math.PI / 3, // came in moving up-right
      arcFactor: 0.1,
      overshoot: false,
      seed: 42,
    });
    assert.ok(pts.length >= 16, `expected high-frequency smooth trajectory, got ${pts.length}`);
    assert.equal(pts[pts.length - 1].x, 760);
    assert.equal(pts[pts.length - 1].y, 400);
    // Departure momentum from up-right should lift early points upward (y < 400)
    const earlyMinY = Math.min(...pts.slice(0, Math.floor(pts.length * 0.35)).map((p) => p.y));
    assert.ok(earlyMinY < 395, `expected departure momentum upward lift, got minY=${earlyMinY}`);
    // Mid-flight horizontal motion should progress forward smoothly without noisy backward zig-zags
    const mid = pts.slice(2, pts.length - 2);
    const backwardSteps = mid.filter((p) => p.movementX < -2).length;
    assert.equal(backwardSteps, 0, `unexpected noisy backward zig-zags: ${backwardSteps}`);
  });

  it("picks organic 2D Gaussian landing points safely inside element bounds", () => {
    const rect = [100, 200, 220, 48];
    const xs = new Set();
    const ys = new Set();
    for (let s = 1; s <= 40; s += 1) {
      const pt = pickHumanPointInRect(rect, {
        fromX: 40,
        fromY: 220,
        viewportWidth: 1280,
        viewportHeight: 800,
        seed: 500 + s,
      });
      assert.ok(pt.x >= 104 && pt.x <= 316, `x=${pt.x} outside safe rect bounds`);
      assert.ok(pt.y >= 204 && pt.y <= 244, `y=${pt.y} outside safe rect bounds`);
      xs.add(pt.x);
      ys.add(pt.y);
    }
    assert.ok(xs.size >= 10, `expected natural X dispersion inside button, got ${xs.size} unique X`);
    assert.ok(ys.size >= 5, `expected natural Y dispersion inside button, got ${ys.size} unique Y`);

    // Tiny icon must stay tightly centered inside bounds
    const tiny = pickHumanPointInRect([300, 300, 10, 10], { seed: 7 });
    assert.ok(tiny.x >= 302 && tiny.x <= 308);
    assert.ok(tiny.y >= 302 && tiny.y <= 308);
  });

  it("generates realistic lognormal click timings and safe micro-slip only on larger targets", () => {
    const single = sampleHumanClickTimings({ targetWidth: 120, targetHeight: 40, clickCount: 1, seed: 11 });
    assert.ok(single.preClickMs >= 20 && single.preClickMs <= 145);
    assert.equal(single.presses.length, 1);
    assert.ok(single.presses[0].holdMs >= 36 && single.presses[0].holdMs <= 155);

    const dbl = sampleHumanClickTimings({ targetWidth: 14, targetHeight: 14, clickCount: 2, seed: 12 });
    assert.equal(dbl.presses.length, 2);
    assert.ok(dbl.presses[0].afterMs >= 48 && dbl.presses[0].afterMs <= 165);
    // Tiny targets must never slip during press
    assert.equal(dbl.presses[0].slipX, 0);
    assert.equal(dbl.presses[0].slipY, 0);
  });

  it("models wheel scroll inertia decay with increasing inter-tick cadence", () => {
    const chunks = buildHumanScrollChunks({ deltaY: 900, smooth: true, seed: 77 });
    assert.ok(chunks.length >= 6);
    assert.equal(chunks.reduce((a, c) => a + c.deltaY, 0), 900);
    const firstThirdAvgDelay =
      chunks.slice(0, 3).reduce((a, c) => a + c.delayMs, 0) / 3;
    const lastThirdAvgDelay =
      chunks.slice(-3).reduce((a, c) => a + c.delayMs, 0) / 3;
    assert.ok(
      lastThirdAvgDelay >= firstThirdAvgDelay,
      `expected scroll cadence to slow as inertia decays: start=${firstThirdAvgDelay}ms, end=${lastThirdAvgDelay}ms`
    );
  });

  it("exhibits high-probability bounded physical overshoot and pullback reversal on medium/long moves", () => {
    const trials = 36;
    let overshootCount = 0;
    let reversalCount = 0;
    let maxOvershootPx = 0;
    const dx = 420;
    const dy = 140;
    const dist = Math.hypot(dx, dy);
    const ux = dx / dist;
    const uy = dy / dist;

    for (let s = 1; s <= trials; s += 1) {
      const pts = buildHumanMousePath({
        fromX: 140,
        fromY: 180,
        toX: 560,
        toY: 320,
        viewportWidth: 1280,
        viewportHeight: 820,
        seed: 2000 + s,
      });
      const last = pts[pts.length - 1];
      assert.equal(last.x, 560);
      assert.equal(last.y, 320);

      let maxOver = 0;
      let reversed = false;
      for (const p of pts) {
        const proj = (p.x - 140) * ux + (p.y - 180) * uy;
        if (proj - dist > maxOver) maxOver = proj - dist;
        if (maxOver > 2 && p.movementX * ux + p.movementY * uy < 0) reversed = true;
      }
      if (maxOver > 1.5) overshootCount += 1;
      if (reversed) reversalCount += 1;
      if (maxOver > maxOvershootPx) maxOvershootPx = maxOver;
    }

    assert.ok(
      overshootCount / trials >= 0.65,
      `expected high-probability overshoot (>=65%), got ${overshootCount}/${trials}`
    );
    assert.ok(
      reversalCount / trials >= 0.55,
      `expected genuine pullback reversals after overshoot, got ${reversalCount}/${trials}`
    );
    assert.ok(
      maxOvershootPx <= 45,
      `expected bounded realistic human overshoot (<=45px), got ${maxOvershootPx.toFixed(1)}px`
    );
  });

  it("performs continuous fine homing micro-adjustments and organic hand-instability variation across seeds", () => {
    const signatures = new Set();
    for (let s = 1; s <= 12; s += 1) {
      const pts = buildHumanMousePath({
        fromX: 120,
        fromY: 220,
        toX: 540,
        toY: 380,
        viewportWidth: 1280,
        viewportHeight: 820,
        seed: 3100 + s,
      });
      assert.ok(pts.length >= 16);
      assert.equal(pts[pts.length - 1].x, 540);
      assert.equal(pts[pts.length - 1].y, 380);

      // Verify cumulative tMs matches emitted delayMs sum accurately
      const delaySum = pts.reduce((acc, p) => acc + p.delayMs, 0);
      assert.equal(pts[pts.length - 1].tMs, delaySum);

      // Verify fine homing tail: final 25% of steps are delicate micro-adjustments
      const tail = pts.slice(Math.floor(pts.length * 0.75));
      const avgTailStep =
        tail.reduce((acc, p) => acc + Math.hypot(p.movementX, p.movementY), 0) / tail.length;
      assert.ok(
        avgTailStep <= 6.5,
        `expected delicate micro-adjustment homing tail (<=6.5px/step), got ${avgTailStep.toFixed(2)}`
      );

      // Record midpoint signature to confirm hand instability yields unique paths per seed
      const mid = pts[Math.floor(pts.length * 0.5)];
      signatures.add(`${mid.x},${mid.y},${pts.length}`);
    }
    assert.ok(signatures.size >= 8, `expected unique organic trajectories across seeds, got ${signatures.size}`);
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
