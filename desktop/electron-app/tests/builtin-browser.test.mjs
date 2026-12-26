import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const {
  createMousePersona,
  computeDirectionalAnisotropy,
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanDwellTremor,
  buildPostClickRelaxDrift,
  buildHumanScrollChunks,
  buildHumanScrollFlicks,
  buildHumanTypingDelays,
  pickHumanPointInRect,
  sampleHumanClickTimings,
  sampleHumanKeyHoldMs,
  sampleHumanPauseMs,
  humanVelocityProgress,
} = require(path.join(appRoot, "electron", "humanTrajectory.cjs"));

const { buildSync } = require("esbuild");

const {
  createBuiltinBrowserManager,
  computeFittedViewportBounds,
  normalizeLogicalViewport,
  normalizeUrl,
  buildCleanUserAgent,
  buildAcceptLanguageHeader,
  buildCleanSecChUa,
  detectHumanVerificationChallenge,
  resolveKeySpec,
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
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

  it("strictly caps per-step pixel stride on long sweeps and drags (zero jumps or endpoint snaps)", () => {
    for (let s = 1; s <= 16; s += 1) {
      const pts = buildHumanMousePath({
        fromX: 30,
        fromY: 40,
        toX: 1180,
        toY: 750,
        viewportWidth: 1280,
        viewportHeight: 800,
        seed: 4100 + s,
      });
      assert.ok(pts.length >= 100, `expected dense 500 Hz zero-jump path on 1350px move, got ${pts.length}`);
      assert.equal(pts[pts.length - 1].x, 1180);
      assert.equal(pts[pts.length - 1].y, 750);
      let prevX = 30;
      let prevY = 40;
      for (let i = 0; i < pts.length; i += 1) {
        const p = pts[i];
        assert.equal(p.movementX, p.x - prevX);
        assert.equal(p.movementY, p.y - prevY);
        const stride = Math.hypot(p.movementX, p.movementY);
        assert.ok(stride <= 10.5, `step ${i} jumped ${stride.toFixed(1)}px (>10.5px 500Hz cap)`);
        if (i === 0 || i === pts.length - 1) {
          assert.ok(stride <= 6.5, `edge step ${i} snapped ${stride.toFixed(1)}px (>6.5px cap)`);
        }
        prevX = p.x;
        prevY = p.y;
      }
    }

    for (let s = 1; s <= 8; s += 1) {
      const dragPts = buildHumanDragPath({
        fromX: 80,
        fromY: 200,
        toX: 920,
        toY: 540,
        viewportWidth: 1280,
        viewportHeight: 800,
        seed: 5100 + s,
      });
      for (let i = 0; i < dragPts.length; i += 1) {
        const stride = Math.hypot(dragPts[i].movementX, dragPts[i].movementY);
        assert.ok(stride <= 7.5, `drag step ${i} jumped ${stride.toFixed(1)}px (>7.5px 500Hz cap)`);
      }
    }
  });

  it("reports at ~500 Hz during flight with measurable lateral physiological jitter and dwell micro-tremor", () => {
    const pts = buildHumanMousePath({
      fromX: 60,
      fromY: 400,
      toX: 980,
      toY: 400,
      viewportWidth: 1280,
      viewportHeight: 800,
      durationMs: 420,
      overshoot: false,
      seed: 6101,
    });
    // Mid-flight fast samples should run near 500 Hz (~1-3ms inter-event delay)
    const midStart = Math.floor(pts.length * 0.18);
    const midEnd = Math.floor(pts.length * 0.65);
    const midSlice = pts.slice(midStart, midEnd);
    const avgMidDelay = midSlice.reduce((sum, p) => sum + p.delayMs, 0) / midSlice.length;
    assert.ok(
      avgMidDelay >= 1.2 && avgMidDelay <= 3.1,
      `expected ~500 Hz (2ms) mid-flight cadence, got avgMidDelay=${avgMidDelay.toFixed(2)}ms`
    );

    // Measure lateral sign reversals (physiological 8-12 Hz + micro-jitter wobble perpendicular to Y=400)
    let lateralSignFlips = 0;
    let lastNonZeroDy = 0;
    for (const p of pts) {
      if (p.movementY !== 0) {
        if (lastNonZeroDy !== 0 && Math.sign(p.movementY) !== Math.sign(lastNonZeroDy)) {
          lateralSignFlips += 1;
        }
        lastNonZeroDy = p.movementY;
      }
    }
    assert.ok(
      lateralSignFlips >= 4,
      `expected visible physiological hand jitter sign-flips (>=4), got ${lateralSignFlips}`
    );

    // Dwell micro-tremor stays strictly inside safe button bounds (and stays 0 on tiny icons)
    let tremorTriggered = 0;
    const rect = [200, 300, 120, 44];
    for (let s = 1; s <= 20; s += 1) {
      const tw = buildHumanDwellTremor({
        x: 260,
        y: 322,
        durationMs: 120,
        rect,
        viewportWidth: 1280,
        viewportHeight: 800,
        seed: 7000 + s,
      });
      if (tw.length > 0) tremorTriggered += 1;
      for (const e of tw) {
        assert.ok(e.x >= 203 && e.x <= 317, `dwell tremor x=${e.x} escaped safe rect`);
        assert.ok(e.y >= 303 && e.y <= 341, `dwell tremor y=${e.y} escaped safe rect`);
        assert.ok(Math.hypot(e.movementX, e.movementY) <= 1.5, "dwell tremor twitch must be <= 1px per axis");
      }
    }
    assert.ok(tremorTriggered >= 8, `expected physiological dwell tremor on >=40% trials, got ${tremorTriggered}/20`);
    assert.deepEqual(
      buildHumanDwellTremor({ x: 205, y: 205, durationMs: 120, rect: [200, 200, 12, 12], seed: 1 }),
      [],
      "tiny icon must stay rock steady during dwell"
    );
  });

  it("splits long scrolls into multiple natural finger flicks with exact delta sum and human timings", () => {
    const flicks = buildHumanScrollFlicks({ deltaX: 0, deltaY: 1650, smooth: true, seed: 88 });
    assert.ok(flicks.length >= 2, `expected multi-flick scroll for 1650px, got ${flicks.length}`);
    assert.ok(flicks[0].pauseAfterMs >= 75 && flicks[0].pauseAfterMs <= 290);
    assert.equal(flicks[flicks.length - 1].pauseAfterMs, 0);
    const totalY = flicks.reduce(
      (sum, f) => sum + f.chunks.reduce((acc, c) => acc + c.deltaY, 0),
      0
    );
    assert.equal(totalY, 1650);

    const hold = sampleHumanKeyHoldMs({ rapid: true, seed: 9 });
    assert.ok(hold >= 22 && hold <= 108);
    const pause = sampleHumanPauseMs("after_scroll", 10);
    assert.ok(pause >= 65 && pause <= 260);
  });

  it("maintains consistent session mouse persona traits and advances attention rhythm across moves", () => {
    const persona = createMousePersona(42);
    assert.ok(persona.handedness === "right" || persona.handedness === "left");
    assert.ok(persona.speedScale >= 0.85 && persona.speedScale <= 1.2);
    assert.ok(persona.tremorFreqBase >= 8.2 && persona.tremorFreqBase <= 12.0);
    assert.equal(persona.moveCount, 0);

    for (let i = 0; i < 4; i += 1) {
      const pts = buildHumanMousePath({
        fromX: 100 + i * 30,
        fromY: 160,
        toX: 640 + i * 25,
        toY: 420,
        persona,
        seed: 8000 + i,
      });
      assert.equal(pts[pts.length - 1].x, 640 + i * 25);
      assert.equal(pts[pts.length - 1].y, 420);
      assert.equal(pts[pts.length - 1].tMs, pts.reduce((a, p) => a + p.delayMs, 0));
    }
    assert.equal(persona.moveCount, 4);
  });

  it("models biomechanical directional anisotropy (vertical push/pull slower with wider lateral wander than horizontal)", () => {
    const horiz = computeDirectionalAnisotropy(0, "right");
    const vert = computeDirectionalAnisotropy(Math.PI / 2, "right");
    assert.ok(
      vert.durationScale > horiz.durationScale,
      `expected vertical durationScale (${vert.durationScale}) > horizontal (${horiz.durationScale})`
    );
    assert.ok(
      vert.lateralWanderScale > horiz.lateralWanderScale,
      `expected vertical lateralWanderScale (${vert.lateralWanderScale}) > horizontal (${horiz.lateralWanderScale})`
    );

    let horizMs = 0;
    let vertMs = 0;
    const trials = 16;
    for (let s = 1; s <= trials; s += 1) {
      const pH = buildHumanMousePath({
        fromX: 140,
        fromY: 360,
        toX: 640,
        toY: 360,
        seed: 8500 + s,
      });
      const pV = buildHumanMousePath({
        fromX: 400,
        fromY: 120,
        toX: 400,
        toY: 620,
        seed: 8500 + s,
      });
      horizMs += pH[pH.length - 1].tMs;
      vertMs += pV[pV.length - 1].tMs;
    }
    assert.ok(
      vertMs > horizMs,
      `expected vertical 500px moves to take longer than horizontal: vert=${vertMs}ms vs horiz=${horizMs}ms`
    );
  });

  it("biases wide text inputs toward reading-start left-of-center while keeping buttons centered", () => {
    const rect = [100, 200, 320, 42];
    let inputSumX = 0;
    let buttonSumX = 0;
    const n = 50;
    for (let s = 1; s <= n; s += 1) {
      const pi = pickHumanPointInRect(rect, { tag: "input", seed: 9100 + s });
      const pb = pickHumanPointInRect(rect, { tag: "button", seed: 9100 + s });
      assert.ok(pi.x >= 104 && pi.x <= 416 && pi.y >= 204 && pi.y <= 238);
      assert.ok(pb.x >= 104 && pb.x <= 416 && pb.y >= 204 && pb.y <= 238);
      inputSumX += pi.x;
      buttonSumX += pb.x;
    }
    const inputMeanX = inputSumX / n;
    const buttonMeanX = buttonSumX / n;
    assert.ok(
      inputMeanX < 100 + 320 * 0.45,
      `expected wide <input> mean landing left-of-center (<244), got ${inputMeanX.toFixed(1)}`
    );
    assert.ok(
      buttonMeanX > inputMeanX + 20,
      `expected button landing closer to center than wide input: button=${buttonMeanX.toFixed(1)}, input=${inputMeanX.toFixed(1)}`
    );
  });

  it("produces smooth bounded post-click wrist-relaxation drift at 500 Hz without jumping", () => {
    const rightPersona = createMousePersona(101);
    rightPersona.handedness = "right";
    let fired = 0;
    for (let s = 1; s <= 50; s += 1) {
      const pts = buildPostClickRelaxDrift({
        x: 620,
        y: 380,
        prevAngle: 0.3,
        viewportWidth: 1280,
        viewportHeight: 800,
        persona: rightPersona,
        seed: 9500 + s,
      });
      if (pts.length > 0) fired += 1;
    }
    assert.ok(
      fired >= 8 && fired <= 34,
      `expected organic ~38% post-click relax drift frequency, got ${fired}/50`
    );

    for (let s = 1; s <= 20; s += 1) {
      const pts = buildPostClickRelaxDrift({
        x: 620,
        y: 380,
        prevAngle: 0.25,
        viewportWidth: 1280,
        viewportHeight: 800,
        persona: rightPersona,
        force: true,
        seed: 9700 + s,
      });
      assert.ok(pts.length >= 2, `expected multi-step relax drift, got ${pts.length}`);
      const last = pts[pts.length - 1];
      const netDist = Math.hypot(last.x - 620, last.y - 380);
      assert.ok(netDist >= 1.5 && netDist <= 7.8, `unexpected relax drift distance: ${netDist.toFixed(2)}px`);
      assert.equal(last.tMs, pts.reduce((a, p) => a + p.delayMs, 0));
      for (const p of pts) {
        assert.ok(p.x >= 2 && p.x <= 1277 && p.y >= 2 && p.y <= 797);
        assert.ok(Math.hypot(p.movementX, p.movementY) <= 1.5, "relax drift step must be <= 1px per axis");
      }
    }
  });
});

describe("built-in browser tab lifecycle", () => {
  function setup(t, options = {}) {
    const views = [];
    const attached = new Set();
    const host = {
      isDestroyed: () => false,
      contentView: {
        addChildView: view => attached.add(view),
        removeChildView: view => attached.delete(view),
      },
    };
    class Contents extends EventEmitter {
      url = "about:blank";
      destroyed = false;
      loading = false;
      commands = [];
      snapshots = 0;
      debugger = Object.assign(new EventEmitter(), {
        attach: () => { this.attached = true; },
        isAttached: () => Boolean(this.attached),
        detach: () => { this.attached = false; this.debugger.emit("detach"); },
        sendCommand: async (_method, params) => { this.commands.push(params); },
      });
      isDestroyed() { return this.destroyed; }
      getUserAgent() { return ""; }
      setWindowOpenHandler() {}
      getURL() { return this.url; }
      getTitle() { return this.url; }
      isLoading() { return this.loading; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      start(url) {
        this.loading = true;
        this.emit("did-start-navigation", {}, url, false, true);
        this.emit("did-start-loading");
      }
      commit(url) {
        this.url = url;
        this.emit("did-navigate", {}, url);
        this.emit("dom-ready");
        this.emit("did-finish-load");
        this.stop();
      }
      async loadURL(url) { this.start(url); this.commit(url); }
      stop() { this.loading = false; this.emit("did-stop-loading"); }
      async executeJavaScript() { this.snapshots++; return { url: this.url }; }
      close() { this.destroyed = true; this.emit("destroyed"); }
    }
    class View {
      webContents = new Contents();
      constructor() { views.push(this); }
      setBounds(bounds) { this.bounds = bounds; }
      getBounds() { return this.bounds; }
      setVisible(visible) { this.visible = visible; }
    }
    const manager = createBuiltinBrowserManager({
      electron: {
        app: { getPath: () => appRoot },
        WebContentsView: View,
        session: { fromPartition: () => ({ getUserAgent: () => "" }) },
      },
      getHostWindow: () => host,
      getChatProject: async () => "p",
      ...options,
    });
    t.after(() => manager.shutdown());
    const user = payload => manager.runAction(payload, { fromUser: true });
    return { manager, views, attached, user, run: manager.runAction };
  }

  it("protects other chats' active and older tabs, even for explicit and window close", async t => {
    const { run, user, manager } = setup(t);
    const a = await run({ action: "open_tab", _chat_id: "a" });
    await assert.rejects(run({ action: "close_tab", _chat_id: "b" }), /belongs to another chat/);
    await assert.rejects(run({ action: "window", operation: "close", _chat_id: "b" }), /No browser tab/);
    assert.equal(manager.getStatus().tab_count, 1);
    const second = await run({ action: "open_tab", _chat_id: "a" });
    await assert.rejects(run({ action: "close_tab", _chat_id: "b", tab_id: a.tab_id }), /belongs to another chat/);
    await run({ action: "switch_tab", _chat_id: "b", tab_id: second.tab_id });
    await assert.rejects(run({ action: "close_tab", _chat_id: "b" }), /belongs to another chat/);
    await run({ action: "open_tab", _chat_id: "b" });
    const scoped = await run({ action: "window", operation: "close", _chat_id: "b" });
    assert.deepEqual(scoped.tabs.map(tab => tab.id), [a.tab_id, second.tab_id]);
    await run({ action: "close_tab", _chat_id: "a" });
    assert.equal((await user({ action: "close_tab", tab_id: a.tab_id })).tab_count, 0);
    await assert.rejects(run({ action: "close_tab", _chat_id: "a" }), /No browser tab/);
    assert.equal(manager.getStatus().tab_count, 0);
  });

  it("drops closed batch targets without creating tabs or evaluating disabled snapshots", async t => {
    const { run, views, manager } = setup(t);
    const batch = { action: "batch", actions: [{ action: "close_tab" }] };
    const one = await run({ action: "open_tab" });
    const noSnap = await run({ ...batch, tab_id: one.tab_id, include_snapshot: false });
    assert.equal(noSnap.ok, true);
    assert.equal(noSnap.steps[0].ok, true);
    assert.equal(noSnap.tab_id, null);
    assert.equal(noSnap.snapshot, undefined);
    assert.equal(manager.getStatus().tab_count, 0);
    const keep = await run({ action: "open_tab" });
    const close = await run({ action: "open_tab" });
    const snap = await run({ ...batch, tab_id: close.tab_id });
    assert.equal(snap.tab_id, keep.tab_id);
    assert.equal(snap.snapshot.tab_id, keep.tab_id);
    const empty = await run(batch);
    assert.equal(empty.tab_id, null);
    assert.equal((await run(batch)).ok, false);
    assert.equal(manager.getStatus().tab_count, 0);
    assert.deepEqual(views.map(v => v.webContents.snapshots), [0, 1, 0]);
  });

  it("hides stale views during capture, then recovers a lost mouse_up on the original tab", async t => {
    const { run, user, views, manager, attached } = setup(t, { pointerHoldTimeoutMs: 30 });
    const viewport = { owner: "dock", project_id: "p", visible: true, width: 640, height: 400 };
    manager.setViewport(viewport);
    const first = await run({ action: "open_tab", _chat_id: "a" });
    const second = await run({ action: "open_tab", _chat_id: "b", activate: false });
    const press = { action: "mouse_down", _chat_id: "a", button: "right", humanize: false };
    await run(press);
    await user({ action: "switch_tab", tab_id: second.tab_id });
    assert.equal(views[0].visible, false);
    assert.deepEqual([...attached], [views[0]]);
    manager.setViewport({ ...viewport, visible: false });
    await new Promise(resolve => setTimeout(resolve, 80));
    const release = views[0].webContents.commands.at(-1);
    assert.equal(release.type, "mouseReleased");
    assert.equal(release.button, "right");
    assert.equal(release.buttons, 0);
    assert.equal(attached.size, 0);
    manager.setViewport(viewport);
    assert.deepEqual([...attached], [views[1]]);
    await user({ action: "switch_tab", tab_id: first.tab_id });
    await run(press);
    manager.setViewport(null);
    assert.equal(views[0].visible, false);
    assert.deepEqual([...attached], [views[0]]);
    views[0].webContents.debugger.detach();
    assert.equal(attached.size, 0);
  });

  it("releases a cancelled batch press and flushes a failed mouse_up", async t => {
    const { run, views, manager, attached } = setup(t);
    manager.setViewport({ visible: true, width: 640, height: 400 });
    await run({ action: "open_tab" });
    const wc = views[0].webContents;
    const down = { action: "mouse_down", humanize: false };
    const result = await run({
      action: "batch", include_snapshot: false,
      actions: [down, { action: "window", operation: "hide" }, { action: "back" }],
    });
    assert.equal(result.failed_at, 2);
    assert.equal(wc.commands.at(-1).type, "mouseReleased");
    assert.equal(attached.size, 0);
    manager.setViewport({ visible: true, width: 640, height: 400 });
    await run(down);
    manager.setViewport(null);
    assert.equal(attached.size, 1);
    wc.debugger.sendCommand = async () => { throw new Error("Renderer disconnected"); };
    await assert.rejects(run({ action: "mouse_up", humanize: false }), /Renderer disconnected/);
    assert.equal(attached.size, 0);
  });

  it("waits for a slow history commit, in-page forward and both reload modes", async t => {
    const { run, user, views } = setup(t);
    await run({ action: "open_tab" });
    const wc = views[0].webContents;
    const url = "https://example.test/slow";
    wc.navigationHistory = {
      canGoBack: () => true,
      goBack() {
        wc.start(url);
        wc.emit("did-finish-load"); // stale document
        wc.emit("did-fail-load", {}, -5, "failed", "frame", false);
        wc.emit("did-navigate-in-page", {}, "frame", false);
        setTimeout(() => wc.commit(url), 500);
      },
      canGoForward: () => true,
      goForward() {
        wc.url += "#section";
        wc.emit("did-navigate-in-page", {}, wc.url, true);
      },
    };
    assert.equal((await run({ action: "back" })).url, url);
    assert.equal((await user({ action: "forward" })).url, url + "#section");
    for (const ignore_cache of [false, true]) {
      const target = url + (ignore_cache ? "/fresh" : "/reload");
      wc[ignore_cache ? "reloadIgnoringCache" : "reload"] = () => {
        wc.start(target);
        setTimeout(() => wc.commit(target), 350);
      };
      assert.equal((await user({ action: "reload", ignore_cache })).url, target);
    }
  });

  it("distinguishes no history, failed, cancelled, superseded and closed navigations", async t => {
    const { run, user, manager, views } = setup(t);
    await assert.rejects(run({ action: "back" }), /No active tab/);
    assert.equal(manager.getStatus().tab_count, 0);
    const { tab_id } = await run({ action: "open_tab" });
    const wc = views[0].webContents;
    const url = "https://example.test/loading";
    const listeners = () => wc.eventNames().map(name => [name, wc.listenerCount(name)]);
    const original = listeners();
    await assert.rejects(run({ action: "back" }), /no history/);
    assert.match((await user({ action: "forward" })).error, /no history/);
    wc.canGoBack = () => true;
    wc.goBack = () => {
      wc.start(url);
      wc.emit("did-fail-load", {}, -105, "failed", url, true);
      wc.stop();
    };
    await assert.rejects(run({ action: "back" }), { code: "NAV_FAILED" });
    assert.equal(manager.getStatus().tabs[0].can_retry_stopped, false);
    wc.reload = () => {
      wc.start(url);
      wc.emit("did-fail-provisional-load", {}, -3, "aborted", url, true);
      wc.stop();
    };
    assert.equal((await user({ action: "reload" })).cancelled, true);
    wc.reload = () => wc.start(url);
    const stopped = user({ action: "reload" });
    await user({ action: "stop" });
    assert.equal((await stopped).cancelled, true);
    const replaced = user({ action: "reload" });
    const nav = user({ action: "navigate", url, include_snapshot: false });
    assert.equal((await replaced).cancelled, true);
    assert.equal((await nav).url, url);
    assert.deepEqual(listeners(), original);
    const closing = user({ action: "reload" });
    await new Promise(resolve => setImmediate(resolve));
    await user({ action: "close_tab", tab_id });
    assert.equal((await closing).cancelled, true);
  });

  it("keeps one retry for a timed-out explicit address, never for a stopped reload", async t => {
    const { run, user, manager, views } = setup(t);
    const { tab_id } = await run({ action: "open_tab" });
    const wc = views[0].webContents;
    const url = "https://example.test/slow";
    let attempts = 0;
    let delayed;
    wc.loadURL = async target => {
      wc.start(target);
      if (++attempts === 1) delayed = setTimeout(() => wc.commit(target), 2500);
      else wc.commit(target);
    };
    wc.once("did-stop-loading", () => clearTimeout(delayed));
    await assert.rejects(run({ action: "navigate", url, timeout_ms: 1000 }), /Navigation timed out/);
    const tab = manager.getStatus().tabs[0];
    assert.equal(tab.navigation_error, "timeout");
    assert.equal(tab.can_retry_stopped, true);
    assert.equal(tab.retry_host, "example.test");
    const retry = { action: "reload", tab_id, retry_stopped: true, navigation_id: tab.navigation_id };
    const results = await Promise.all([user(retry), user(retry)]);
    assert.equal(attempts, 2);
    assert.equal(results.find(result => result.ok).url, url);
    assert.equal(results.filter(result => result.cancelled).length, 1);
    wc.reload = () => wc.start(url);
    const reload = user({ action: "reload", tab_id });
    await user({ action: "stop", tab_id });
    assert.equal((await reload).cancelled, true);
    assert.equal(manager.getStatus().tabs[0].can_retry_stopped, false);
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

  it("builds a clean Chrome user agent without Electron or Subwake identifiers", () => {
    const ua = buildCleanUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) subwake-desktop/1.0.0 Chrome/136.0.0.0 Electron/45.2.1 Safari/537.36"
    );
    assert.ok(!/Electron\//i.test(ua));
    assert.ok(!/subwake/i.test(ua));
    assert.match(ua, /Chrome\/136\.0\.0\.0/);

    const installedUa = buildCleanUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Subwake/1.0.0 Chrome/156.0.8078.75 Safari/537.36"
    );
    assert.equal(
      installedUa,
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.75 Safari/537.36"
    );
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

  it("prevents cursor teleports across mouse_down/move/mouse_up, off-screen wheel scrolling, and tab switches", async () => {
    const { EventEmitter } = await import("node:events");
    const cdpEvents = [];
    let scrollY = 0;

    class ContinuousFakeWebContents extends EventEmitter {
      constructor() {
        super();
        this._url = "https://example.test/form";
        this._title = "Form";
        this._destroyed = false;
        this._attached = false;
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => { this._attached = true; },
          detach: () => { this._attached = false; },
          isAttached: () => this._attached,
          sendCommand: (method, params) => {
            if (method === "Input.dispatchMouseEvent") {
              cdpEvents.push({ ...params, ts: performance.now() });
              if (params.type === "mouseWheel") {
                scrollY += Number(params.deltaY) || 0;
              }
            }
            return Promise.resolve({});
          },
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return "Mozilla/5.0 Chrome/136.0.0.0"; }
      setUserAgent() {}
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return false; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return 1; }
      async loadURL(url) {
        this._url = url;
        queueMicrotask(() => {
          this.emit("did-navigate");
          this.emit("dom-ready");
          this.emit("did-finish-load");
        });
      }
      async executeJavaScript(script) {
        const s = String(script);
        // Inspect off-screen element at document y = 1500 until wheeled into view
        if (s.includes("#below-fold")) {
          const top = 1500 - scrollY;
          const inView = top >= 24 && top + 40 <= 800 - 24;
          return {
            ok: true,
            in_view: inView,
            x: 420,
            y: Math.max(1, Math.min(799, Math.round(top + 20))),
            raw_x: 420,
            raw_y: Math.round(top + 20),
            rect: [340, Math.round(top), 160, 40],
            tag: "button",
            viewport: { width: 1200, height: 800 },
            scroll: { x: 0, y: scrollY, max_x: 0, max_y: 2400 },
          };
        }
        return {};
      }
      close() {
        this._destroyed = true;
        this.emit("destroyed");
      }
    }

    class FakeView {
      constructor() {
        this.webContents = new ContinuousFakeWebContents();
        this._bounds = { x: 0, y: 0, width: 1200, height: 800 };
      }
      setBounds(b) { this._bounds = b; }
      getBounds() { return this._bounds; }
      setVisible() {}
    }

    const fakeHost = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      contentView: { addChildView() {}, removeChildView() {} },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        WebContentsView: FakeView,
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 Chrome/136.0.0.0",
            setUserAgent() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHost,
      onStatusChanged: () => {},
      onRevealRequested: () => {},
    });

    await mgr.runAction({ action: "move", x: 120, y: 140, humanize: false });
    cdpEvents.length = 0;

    // 1. mouse_down at a distant point MUST glide continuously first (never teleport)
    await mgr.runAction({ action: "mouse_down", x: 460, y: 260, duration_ms: 90 });
    const pressIdx = cdpEvents.findIndex((e) => e.type === "mousePressed");
    assert.ok(pressIdx >= 8, `expected smooth glide before mouse_down press, got pressIdx=${pressIdx}`);
    const beforePressMoves = cdpEvents.slice(0, pressIdx).filter((e) => e.type === "mouseMoved");
    for (let i = 1; i < beforePressMoves.length; i += 1) {
      const hop = Math.hypot(
        beforePressMoves[i].x - beforePressMoves[i - 1].x,
        beforePressMoves[i].y - beforePressMoves[i - 1].y
      );
      assert.ok(hop <= 22, `mouse_down glide jumped ${hop.toFixed(1)}px`);
    }

    // 2. Subsequent move while button is held MUST keep buttons=1 on every mouseMoved
    const moveStartIdx = cdpEvents.length;
    await mgr.runAction({ action: "move", x: 640, y: 310, duration_ms: 80 });
    const heldMoves = cdpEvents.slice(moveStartIdx).filter((e) => e.type === "mouseMoved");
    assert.ok(heldMoves.length >= 6);
    assert.ok(
      heldMoves.every((e) => e.buttons === 1),
      "move while mouse_down active must preserve held buttons bitmask"
    );

    // 3. mouse_up at another coordinate MUST drag smoothly with buttons=1 before mouseReleased
    const upStartIdx = cdpEvents.length;
    await mgr.runAction({ action: "mouse_up", x: 760, y: 340, duration_ms: 80 });
    const upEvents = cdpEvents.slice(upStartIdx);
    const relIdx = upEvents.findIndex((e) => e.type === "mouseReleased");
    assert.ok(relIdx >= 5, `expected smooth drag before mouse_up release, got relIdx=${relIdx}`);
    assert.ok(
      upEvents.slice(0, relIdx).every((e) => e.type === "mouseMoved" && e.buttons === 1),
      "mouse_up drag must hold buttons=1 until release"
    );
    assert.equal(upEvents[relIdx].buttons, 0);

    // 4. Clicking an off-screen element MUST wheel-scroll smoothly into view first (no instant jump)
    const wheelStartIdx = cdpEvents.length;
    await mgr.runAction({ action: "click", selector: "#below-fold", duration_ms: 80 });
    const wheelEvents = cdpEvents.slice(wheelStartIdx).filter((e) => e.type === "mouseWheel");
    assert.ok(
      wheelEvents.length >= 4,
      `expected humanized wheel scroll events for off-screen element, got ${wheelEvents.length}`
    );
    assert.ok(scrollY > 800, `expected page scrolled down via wheel, got scrollY=${scrollY}`);

    // 5. Opening a new tab inherits continuous cursor position instead of randomizing
    const cursorBeforeTab = mgr.getStatus().cursor;
    await mgr.runAction({ action: "open_tab", url: "about:blank", background: true });
    const cursorAfterTab = mgr.getStatus().cursor;
    assert.equal(cursorAfterTab.x, cursorBeforeTab.x);
    assert.equal(cursorAfterTab.y, cursorBeforeTab.y);

    await mgr.shutdown();
  });

  it("unifies logical viewport across standalone page, sidebar dock, and hidden mode without clamping cursor or drifting layout", async () => {
    const { EventEmitter } = await import("node:events");

    // 1. Verify exact math parity between Electron main (`builtinBrowser.cjs`) and React (`browserViewport.ts`)
    const tsBuild = buildSync({
      entryPoints: [path.join(appRoot, "src", "lib", "browserViewport.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "node20",
    });
    const tsMod = await import(
      `data:text/javascript;base64,${Buffer.from(tsBuild.outputFiles[0].text, "utf8").toString("base64")}`
    );

    const stages = [
      { x: 52, y: 122, width: 1484, height: 742 },  // standalone page (1080p @ 125%)
      { x: 52, y: 122, width: 1868, height: 958 },  // standalone page (1080p @ 100%)
      { x: 996, y: 122, width: 540, height: 742 },  // default sidebar dock
      { x: 976, y: 122, width: 560, height: 820 },  // sidebar dock 560px
      { x: 816, y: 122, width: 720, height: 820 },  // wider sidebar dock
    ];
    for (const preset of tsMod.BROWSER_VIEWPORT_PRESETS) {
      for (const stage of stages) {
        const mainFit = computeFittedViewportBounds(stage, preset);
        const uiFit = tsMod.computeFittedViewport(stage.width, stage.height, preset.width, preset.height);
        assert.equal(mainFit.width, uiFit.width, `width parity for ${preset.id} in ${stage.width}x${stage.height}`);
        assert.equal(mainFit.height, uiFit.height, `height parity for ${preset.id} in ${stage.width}x${stage.height}`);
        assert.equal(mainFit.x, stage.x + uiFit.offsetX);
        assert.equal(mainFit.y, stage.y + uiFit.offsetY);
        assert.ok(mainFit.width <= stage.width && mainFit.height <= stage.height);
        // Logical width & height reconstructed from bounds / scale stay exact within <= 1px
        assert.ok(Math.abs(mainFit.width / mainFit.scale - preset.width) <= 0.5);
        assert.ok(Math.abs(mainFit.height / mainFit.scale - preset.height) <= 1.0);
      }
    }

    // 2. Verify manager keeps exact 1280x800 logical resolution across dock <-> page <-> hidden transitions
    const zoomHistory = [];
    const boundsHistory = [];
    class ZoomFakeWebContents extends EventEmitter {
      constructor() {
        super();
        this._url = "https://example.test/app";
        this._title = "App";
        this._destroyed = false;
        this._attached = false;
        this._zoom = 1;
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => { this._attached = true; },
          detach: () => { this._attached = false; },
          isAttached: () => this._attached,
          sendCommand: () => Promise.resolve({}),
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return "Mozilla/5.0 Chrome/136.0.0.0"; }
      setUserAgent() {}
      setVisualZoomLevelLimits() { return Promise.resolve(); }
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return false; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return this._zoom; }
      setZoomFactor(z) {
        this._zoom = z;
        zoomHistory.push(z);
      }
      async loadURL(url) {
        this._url = url;
        // Simulate Chromium resetting zoom to 1.0 on cross-origin navigation before did-navigate fires
        this._zoom = 1;
        queueMicrotask(() => {
          this.emit("did-start-navigation", {}, url, false, true);
          this.emit("did-navigate");
          this.emit("dom-ready");
          this.emit("did-finish-load");
        });
      }
      async executeJavaScript() { return {}; }
      close() { this._destroyed = true; this.emit("destroyed"); }
    }

    let createdView = null;
    class ZoomFakeView {
      constructor() {
        this.webContents = new ZoomFakeWebContents();
        this._bounds = { x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
        createdView = this;
      }
      setBounds(b) {
        this._bounds = b;
        boundsHistory.push(b);
      }
      getBounds() { return this._bounds; }
      setVisible() {}
    }

    const fakeHost = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      getContentBounds: () => ({ x: 0, y: 0, width: 1536, height: 864 }),
      contentView: { addChildView() {}, removeChildView() {} },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        WebContentsView: ZoomFakeView,
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 Chrome/136.0.0.0",
            setUserAgent() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHost,
      onStatusChanged: () => {},
      onRevealRequested: () => {},
    });

    await mgr.runAction({ action: "navigate", url: "https://example.test/page", include_snapshot: false });
    assert.ok(createdView);

    // Move cursor to right side of 1280x800 canvas (x = 1150, beyond dock physical width 540!)
    await mgr.runAction({ action: "move", x: 1150, y: 620, humanize: false });
    assert.equal(mgr.getStatus().cursor.x, 1150);
    assert.equal(mgr.getStatus().cursor.y, 620);

    // Switch to narrow sidebar dock (540x742): bounds scale down, zoom scales down, logical viewport stays 1280x800, cursor is NOT clamped!
    const dockStatus = mgr.setViewport({ visible: true, x: 996, y: 122, width: 540, height: 742 });
    assert.equal(dockStatus.viewport.width, 1280);
    assert.equal(dockStatus.viewport.height, 800);
    assert.equal(dockStatus.cursor.x, 1150, "switching to narrow dock must NOT clamp AI cursor x");
    assert.equal(dockStatus.cursor.y, 620, "switching to narrow dock must NOT clamp AI cursor y");
    const dockBounds = createdView.getBounds();
    const dockZoom = createdView.webContents.getZoomFactor();
    assert.ok(dockBounds.width <= 540 && dockBounds.height <= 742);
    assert.ok(Math.abs(dockBounds.width / dockZoom - 1280) <= 0.5);
    assert.ok(Math.abs(dockBounds.height / dockZoom - 800) <= 0.5);
    // User zoom_factor reported to toolbar stays 1 (not polluted by fit scale)
    assert.equal(dockStatus.tabs[0].zoom_factor, 1);

    // Cross-origin navigation while docked re-enforces dock fit zoom automatically
    await mgr.runAction({ action: "navigate", url: "https://another.example/next", include_snapshot: false });
    assert.ok(
      Math.abs(createdView.webContents.getZoomFactor() - dockZoom) < 0.001,
      "cross-origin navigation in dock mode must keep fitted viewport zoom"
    );

    // Switch to standalone full page (1484x742): logical resolution stays exact 1280x800
    const pageStatus = mgr.setViewport({ visible: true, x: 52, y: 122, width: 1484, height: 742 });
    assert.equal(pageStatus.viewport.width, 1280);
    assert.equal(pageStatus.viewport.height, 800);
    const pageBounds = createdView.getBounds();
    const pageZoom = createdView.webContents.getZoomFactor();
    assert.ok(Math.abs(pageBounds.width / pageZoom - 1280) <= 0.5);
    assert.ok(Math.abs(pageBounds.height / pageZoom - 800) <= 0.5);

    // Hide browser (background AI): resets off-tree bounds to 1280x800 @ 1.0 zoom
    const hiddenStatus = mgr.setViewport({ visible: false });
    assert.equal(hiddenStatus.viewport.width, 1280);
    assert.equal(hiddenStatus.viewport.height, 800);
    assert.deepEqual(createdView.getBounds(), { x: 0, y: 0, width: 1280, height: 800 });
    assert.equal(createdView.webContents.getZoomFactor(), 1);

    // Seamless owner handoff: stale `{ visible: false, owner: "page" }` must NOT hide an active `owner: "dock"` viewport
    mgr.setViewport({ visible: true, owner: "dock", x: 996, y: 122, width: 540, height: 742 });
    const afterStalePageCleanup = mgr.setViewport({ visible: false, owner: "page" });
    assert.equal(afterStalePageCleanup.window_visible, true, "stale page cleanup must not hide active dock viewport");
    const afterRealDockHide = mgr.setViewport({ visible: false, owner: "dock" });
    assert.equal(afterRealDockHide.window_visible, false);

    // User zoom multiplies cleanly with display scale and reports userZoomFactor independently
    mgr.setViewport({ visible: true, x: 996, y: 122, width: 540, height: 742 });
    await mgr.runAction({ action: "set_zoom", zoom_factor: 1.25 });
    assert.equal(mgr.getStatus().tabs[0].zoom_factor, 1.25);
    assert.ok(Math.abs(createdView.webContents.getZoomFactor() - dockZoom * 1.25) < 0.002);

    // Changing unified preset via set_viewport_size / window resize updates all modes cleanly
    const resized = await mgr.runAction({ action: "window", operation: "resize", width: 1440, height: 900 });
    assert.equal(resized.viewport.width, 1440);
    assert.equal(resized.viewport.height, 900);
    assert.deepEqual(normalizeLogicalViewport(200, 100), { width: 640, height: 480 });

    await mgr.shutdown();
  });

  it("silently saves browser downloads via will-download without OS Save dialog and tracks completion", async () => {
    const {
      createBuiltinBrowserManager,
      sanitizeDownloadFilename,
      resolveSafeDownloadPath,
    } = require(path.join(appRoot, "electron", "builtinBrowser.cjs"));

    // Filename sanitization & Windows reserved-name protection
    assert.equal(sanitizeDownloadFilename("../../evil:file?.pdf"), "evil_file_.pdf");
    assert.equal(sanitizeDownloadFilename("CON.txt"), "_CON.txt");
    assert.equal(sanitizeDownloadFilename("   "), "download.bin");

    const tmpDownloads = fs.mkdtempSync(path.join(os.tmpdir(), "subwake-dl-test-"));
    try {
      const reserved = new Set();
      const firstPath = resolveSafeDownloadPath(tmpDownloads, "report.pdf", reserved);
      assert.equal(firstPath, path.join(tmpDownloads, "report.pdf"));
      // Concurrent reservation deduplicates before file exists on disk
      const secondPath = resolveSafeDownloadPath(tmpDownloads, "report.pdf", reserved);
      assert.equal(secondPath, path.join(tmpDownloads, "report (1).pdf"));
      fs.writeFileSync(firstPath, "existing");
      reserved.clear();
      const thirdPath = resolveSafeDownloadPath(tmpDownloads, "report.pdf", reserved);
      assert.equal(thirdPath, path.join(tmpDownloads, "report (1).pdf"));

      const sessionHandlers = new Map();
      let configuredDownloadPath = null;
      const fakeSession = {
        getUserAgent: () => "Mozilla/5.0 Electron/34.0.0 Chrome/132.0.0.0 Safari/537.36",
        setUserAgent() {},
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        setDownloadPath(p) {
          configuredDownloadPath = p;
        },
        on(event, fn) {
          sessionHandlers.set(event, fn);
        },
      };

      let tabWc = null;
      class FakeWebContentsView {
        constructor() {
          this.bounds = { x: 0, y: 0, width: 1280, height: 800 };
          const listeners = new Map();
          this.webContents = {
            _destroyed: false,
            _url: "about:blank",
            isDestroyed() { return this._destroyed; },
            getUserAgent: () => "Mozilla/5.0 Chrome/132.0.0.0",
            setUserAgent() {},
            setVisualZoomLevelLimits() { return Promise.resolve(); },
            setZoomFactor() {},
            getZoomFactor() { return 1; },
            setWindowOpenHandler() {},
            on(ev, fn) {
              if (!listeners.has(ev)) listeners.set(ev, []);
              listeners.get(ev).push(fn);
            },
            once(ev, fn) { this.on(ev, fn); },
            removeListener(ev, fn) {
              const arr = listeners.get(ev);
              if (arr) listeners.set(ev, arr.filter((x) => x !== fn));
            },
            getURL() { return this._url; },
            getTitle() { return "Download Page"; },
            isLoading: () => false,
            isDevToolsOpened: () => false,
            navigationHistory: { canGoBack: () => false, canGoForward: () => false },
            loadURL(u) {
              this._url = u;
              setTimeout(() => {
                for (const fn of listeners.get("did-finish-load") || []) fn();
              }, 5);
              return Promise.resolve();
            },
            executeJavaScript() { return Promise.resolve(null); },
            sendInputEvent() {},
            debugger: { on() {}, isAttached: () => false, attach() {}, detach() {}, sendCommand: () => Promise.resolve({}) },
            close() { this._destroyed = true; },
          };
          tabWc = this.webContents;
        }
        setBounds(b) { this.bounds = { ...b }; }
        getBounds() { return { ...this.bounds }; }
        setVisible() {}
        setBackgroundColor() {}
      }

      const fakeHost = {
        isDestroyed: () => false,
        contentView: { addChildView() {}, removeChildView() {} },
      };
      const mgr = createBuiltinBrowserManager({
        electron: {
          app: { getPath: (name) => (name === "downloads" ? tmpDownloads : appRoot) },
          BrowserWindow: null,
          WebContentsView: FakeWebContentsView,
          session: { fromPartition: () => fakeSession },
          Menu: null,
          clipboard: null,
        },
        getDataDir: () => appRoot,
        getHostWindow: () => fakeHost,
        onStatusChanged: () => {},
        onRevealRequested: () => {},
      });

      await mgr.runAction({ action: "navigate", url: "https://example.test/files", include_snapshot: false });
      assert.equal(configuredDownloadPath, tmpDownloads);
      const willDownload = sessionHandlers.get("will-download");
      assert.equal(typeof willDownload, "function", "must register will-download handler on browser session");

      // Simulate Chromium firing will-download after clicking a download button
      const itemListeners = new Map();
      let savedTo = null;
      const fakeItem = {
        getFilename: () => "hw4/report.pdf",
        getURL: () => "https://example.test/files/report.pdf",
        getMimeType: () => "application/pdf",
        getTotalBytes: () => 2048,
        getReceivedBytes: () => 512,
        setSavePath(p) { savedTo = p; },
        on(ev, fn) { itemListeners.set(ev, fn); },
        once(ev, fn) { itemListeners.set(ev, fn); },
      };

      willDownload({}, fakeItem, tabWc);
      assert.equal(
        savedTo,
        path.join(tmpDownloads, "report (1).pdf"),
        "will-download must synchronously call setSavePath to suppress Explorer Save As popup"
      );

      const statusDuring = mgr.getStatus();
      assert.equal(statusDuring.download_dir, tmpDownloads);
      assert.equal(statusDuring.active_downloads, 1);
      assert.equal(statusDuring.recent_downloads.length, 1);
      assert.equal(statusDuring.recent_downloads[0].state, "progressing");

      // wait_for_complete resolves as soon as Electron emits done
      const waitPromise = mgr.runAction({ action: "downloads", wait_for_complete: true, timeout_ms: 5000 });
      setTimeout(() => {
        fakeItem.getReceivedBytes = () => 2048;
        itemListeners.get("done")?.({}, "completed");
      }, 40);
      const dlRes = await waitPromise;
      assert.equal(dlRes.ok, true);
      assert.equal(dlRes.active_count, 0);
      assert.equal(dlRes.downloads[0].state, "completed");
      assert.equal(dlRes.downloads[0].save_path, path.join(tmpDownloads, "report (1).pdf"));
      assert.equal(dlRes.downloads[0].received_bytes, 2048);

      await mgr.shutdown();
    } finally {
      fs.rmSync(tmpDownloads, { recursive: true, force: true });
    }
  });

  it("maps ASCII punctuation to proper OEM keyCodes instead of VK_DELETE / Arrow / Home / Insert and centers range inputs", () => {
    // Previously '.'.charCodeAt(0) === 46 sent VK_DELETE, '-' sent VK_INSERT, '%' sent VK_LEFT, '$' sent VK_HOME!
    assert.deepEqual(resolveKeySpec("."), { key: ".", code: "Period", keyCode: 190, electronKey: ".", text: "." });
    assert.deepEqual(resolveKeySpec("-"), { key: "-", code: "Minus", keyCode: 189, electronKey: "-", text: "-" });
    assert.deepEqual(resolveKeySpec("%"), { key: "%", code: "Digit5", keyCode: 53, electronKey: "%", text: "%" });
    assert.deepEqual(resolveKeySpec("$"), { key: "$", code: "Digit4", keyCode: 52, electronKey: "$", text: "$" });
    assert.deepEqual(resolveKeySpec("("), { key: "(", code: "Digit9", keyCode: 57, electronKey: "(", text: "(" });
    assert.equal(resolveKeySpec("€").keyCode, 0);

    // Range slider inputs must stay centered instead of left-biased like text boxes
    const rect = [100, 200, 320, 36];
    let rangeSumX = 0;
    const n = 40;
    for (let s = 1; s <= n; s += 1) {
      const pt = pickHumanPointInRect(rect, { tag: "input", inputType: "range", seed: 4200 + s });
      rangeSumX += pt.x;
    }
    const rangeMeanX = rangeSumX / n;
    assert.ok(
      Math.abs(rangeMeanX - 260) < 18,
      `expected <input type="range"> to stay centered near 260, got ${rangeMeanX.toFixed(1)}`
    );
  });

  it("isolates tabs per _chat_id, enables isolated zoomMode, refuses offscreen y=1 clamping, normalizes screenshots to CSS pixels, defers reparenting during held drag, and enforces combined wait_for", async () => {
    const { EventEmitter } = await import("node:events");
    const zoomModes = [];
    const perTabEvents = new Map();
    let tabCounter = 0;
    let attachedCount = 0;
    let resizeRequests = [];
    let cropRequests = [];

    class IsolatedFakeWebContents extends EventEmitter {
      constructor(id) {
        super();
        this._id = id;
        this._url = "about:blank";
        this._title = "";
        this._destroyed = false;
        this._attached = false;
        this._zoom = 1;
        this._pageText = "Loading...";
        const events = [];
        perTabEvents.set(id, events);
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => { this._attached = true; },
          detach: () => { this._attached = false; },
          isAttached: () => this._attached,
          sendCommand: (method, params) => {
            events.push({ method, params });
            if (method === "Page.captureScreenshot") {
              return Promise.resolve({ data: Buffer.from("FAKE_PNG_1600x1000").toString("base64") });
            }
            return Promise.resolve({});
          },
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return "Mozilla/5.0 Chrome/136.0.0.0"; }
      setUserAgent() {}
      setZoomMode(mode) { zoomModes.push(mode); }
      setVisualZoomLevelLimits() { return Promise.resolve(); }
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return false; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return this._zoom; }
      setZoomFactor(z) { this._zoom = z; }
      async loadURL(url) {
        this._url = url;
        this._title = url;
        queueMicrotask(() => {
          this.emit("did-navigate");
          this.emit("dom-ready");
          this.emit("did-finish-load");
        });
      }
      async executeJavaScript(script) {
        const s = String(script);
        if (s.includes("#stuck-offscreen")) {
          // Simulates an element stuck above the viewport (y = -120) that previously got clamped to y = 1!
          return {
            ok: true,
            in_view: false,
            x: 200,
            y: 1,
            raw_x: 200,
            raw_y: -100,
            rect: [120, -120, 160, 40],
            visible_rect: null,
            tag: "button",
            viewport: { width: 1280, height: 800 },
          };
        }
        if (s.includes("document.body.innerText")) {
          return this._pageText;
        }
        if (s.includes("el.setSelectionRange")) {
          return false;
        }
        return {};
      }
      close() { this._destroyed = true; this.emit("destroyed"); }
    }

    const createdViews = [];
    class IsolatedFakeView {
      constructor() {
        this.webContents = new IsolatedFakeWebContents(++tabCounter);
        this._bounds = { x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
        createdViews.push(this);
      }
      setBounds(b) { this._bounds = b; }
      getBounds() { return this._bounds; }
      setVisible() {}
    }

    // Fake nativeImage simulating a 1600x1000 physical 125%-DPI PNG from CDP
    const makeFakeImg = (w, h) => ({
      getSize: () => ({ width: w, height: h }),
      crop: (r) => {
        cropRequests.push(r);
        return makeFakeImg(r.width, r.height);
      },
      resize: (opts) => {
        resizeRequests.push(opts);
        return makeFakeImg(opts.width, opts.height);
      },
      toPNG: () => Buffer.from(`PNG_${w}x${h}`),
      toJPEG: () => Buffer.from(`JPG_${w}x${h}`),
    });

    const fakeHost = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      isFocused: () => true,
      contentView: {
        addChildView() { attachedCount += 1; },
        removeChildView() { attachedCount = Math.max(0, attachedCount - 1); },
      },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        WebContentsView: IsolatedFakeView,
        nativeImage: {
          createFromBuffer: () => makeFakeImg(1600, 1000),
        },
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 Chrome/136.0.0.0",
            setUserAgent() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHost,
      onStatusChanged: () => {},
      onRevealRequested: () => {},
    });

    // 1. Two concurrent chats navigate without passing tab_id -> each gets its own isolated tab!
    const navA = await mgr.runAction({
      action: "navigate",
      _chat_id: "chat-kevin",
      url: "https://site-a.example/page",
      include_snapshot: false,
    });
    const navB = await mgr.runAction({
      action: "navigate",
      _chat_id: "chat-pm",
      url: "https://site-b.example/page",
      include_snapshot: false,
    });
    assert.notEqual(navA.tab_id, navB.tab_id, "second chat must get a fresh tab instead of hijacking first chat's tab");
    assert.equal(createdViews[0].webContents.getURL(), "https://site-a.example/page");
    assert.equal(createdViews[1].webContents.getURL(), "https://site-b.example/page");
    assert.deepEqual(zoomModes, ["isolated", "isolated"], "every created tab must enable isolated zoomMode");

    // 2. chat-kevin clicking without tab_id still routes to tab-1 (even though tab-2 is activeTabId)!
    const clickA = await mgr.runAction({
      action: "click",
      _chat_id: "chat-kevin",
      x: 320,
      y: 240,
      humanize: true,
    });
    assert.equal(clickA.tab_id, navA.tab_id);
    // Explicit (x, y) click must land on the exact requested coordinate (zero dwell/slip drift)
    assert.equal(clickA.x, 320);
    assert.equal(clickA.y, 240);
    const tab1Presses = perTabEvents.get(1).filter((e) => e.method === "Input.dispatchMouseEvent" && e.params?.type === "mousePressed");
    const tab2Presses = perTabEvents.get(2).filter((e) => e.method === "Input.dispatchMouseEvent" && e.params?.type === "mousePressed");
    assert.equal(tab1Presses.length, 1);
    assert.equal(tab1Presses[0].params.x, 320);
    assert.equal(tab1Presses[0].params.y, 240);
    assert.equal(tab2Presses.length, 0);

    // 3. A third unbound chat trying to mutate without tab_id is refused instead of hijacking chat-pm's tab
    await assert.rejects(
      () => mgr.runAction({ action: "click", _chat_id: "chat-other", x: 100, y: 100, humanize: false }),
      /belongs to another chat session/
    );

    // 4. Clicking an element that stays offscreen after scrolling MUST throw (never silently clamp to y=1!)
    const pressesBefore = perTabEvents.get(1).filter((e) => e.params?.type === "mousePressed").length;
    await assert.rejects(
      () => mgr.runAction({ action: "click", _chat_id: "chat-kevin", selector: "#stuck-offscreen", humanize: false }),
      /outside the visible viewport/
    );
    const pressesAfter = perTabEvents.get(1).filter((e) => e.params?.type === "mousePressed").length;
    assert.equal(pressesAfter, pressesBefore, "offscreen click failure must not emit mousePressed");

    // 5. fill accepts `value` field from schema (not just `text`)
    const fillVal = await mgr.runAction({
      action: "fill",
      _chat_id: "chat-pm",
      value: "schema-value-123",
      clear: false,
    });
    assert.equal(fillVal.ok, true);
    assert.equal(fillVal.tab_id, navB.tab_id);
    assert.ok(
      perTabEvents.get(2).some((e) => e.method === "Input.insertText" && e.params?.text === "schema-value-123"),
      "fill must honor `value` argument"
    );

    // 6. captureScreenshot normalizes 1600x1000 physical capture back to 1280x800 CSS viewport pixels
    resizeRequests = [];
    cropRequests = [];
    const fullShot = await mgr.runAction({ action: "screenshot", _chat_id: "chat-pm" });
    assert.equal(fullShot.image.width, 1280);
    assert.equal(fullShot.image.height, 800);
    assert.equal(fullShot.image.coordinate_space, "css_viewport_pixels");
    assert.deepEqual(resizeRequests[0], { width: 1280, height: 800, quality: "good" });

    // Clipped screenshot crops in 1600x1000 bitmap space (1.25x) then resizes to exact CSS clip size
    resizeRequests = [];
    cropRequests = [];
    const clipShot = await mgr.runAction({
      action: "screenshot",
      _chat_id: "chat-pm",
      clip: { x: 100, y: 80, width: 400, height: 200 },
    });
    assert.deepEqual(cropRequests[0], { x: 125, y: 100, width: 500, height: 250 });
    assert.equal(clipShot.image.width, 400);
    assert.equal(clipShot.image.height, 200);

    // 7. Layout reparenting is deferred while a mouse button is held (`mouse_down`) and flushed on `mouse_up`
    mgr.setViewport({ visible: true, x: 100, y: 80, width: 640, height: 400 });
    assert.equal(attachedCount, 1);
    await mgr.runAction({ action: "mouse_down", _chat_id: "chat-pm", x: 200, y: 200, humanize: false });
    mgr.setViewport({ visible: false });
    assert.equal(attachedCount, 1, "hiding viewport mid-drag must defer view detachment until button release");
    await mgr.runAction({ action: "mouse_up", _chat_id: "chat-pm", x: 260, y: 220, humanize: false });
    assert.equal(attachedCount, 0, "deferred viewport detach must flush immediately on mouse_up");

    // 8. wait_for enforces ALL combined conditions simultaneously (url_contains + text)
    createdViews[1].webContents._pageText = "Still loading";
    setTimeout(() => {
      createdViews[1].webContents._pageText = "Dashboard Ready";
    }, 90);
    const waitRes = await mgr.runAction({
      action: "wait_for",
      _chat_id: "chat-pm",
      url_contains: "site-b.example",
      text: "Dashboard Ready",
      timeout_ms: 2000,
    });
    assert.equal(waitRes.ok, true);
    assert.equal(waitRes.satisfied, true);
    assert.ok(waitRes.waited_ms >= 50, `wait_for must wait until BOTH url_contains and text match (waited ${waitRes.waited_ms}ms)`);

    await mgr.shutdown();
  });

  it("prompts per-origin for camera/microphone media permission, caches session decision, and keeps CDP lazy without Runtime.enable", async () => {
    const { EventEmitter } = await import("node:events");
    let permRequestHandler = null;
    let permCheckHandler = null;
    let promptCalls = 0;
    const cdpMethods = [];

    class MediaFakeWebContents extends EventEmitter {
      constructor() {
        super();
        this.id = 42;
        this._url = "https://x.com/i/jf/onboarding/web";
        this._title = "X";
        this._destroyed = false;
        this._attached = false;
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => { this._attached = true; },
          detach: () => { this._attached = false; },
          isAttached: () => this._attached,
          sendCommand: (method) => {
            cdpMethods.push(method);
            return Promise.resolve({});
          },
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return "Mozilla/5.0 Subwake/1.0.0 Chrome/156.0.0.0 Safari/537.36"; }
      setUserAgent() {}
      setZoomMode() {}
      setVisualZoomLevelLimits() { return Promise.resolve(); }
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return false; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return 1; }
      async loadURL(url) {
        this._url = url;
        queueMicrotask(() => {
          this.emit("did-navigate");
          this.emit("dom-ready");
          this.emit("did-finish-load");
        });
      }
      async executeJavaScript() { return {}; }
      close() { this._destroyed = true; this.emit("destroyed"); }
    }

    let createdWc = null;
    class MediaFakeView {
      constructor() {
        this.webContents = new MediaFakeWebContents();
        createdWc = this.webContents;
        this._bounds = { x: 0, y: 0, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
      }
      setBounds(b) { this._bounds = b; }
      getBounds() { return this._bounds; }
      setVisible() {}
    }

    const fakeHost = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      isFocused: () => true,
      contentView: { addChildView() {}, removeChildView() {} },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        WebContentsView: MediaFakeView,
        dialog: {
          showMessageBox: async () => {
            promptCalls += 1;
            return { response: 0 }; // user clicks "允许"
          },
        },
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 Subwake/1.0.0 Chrome/156.0.0.0 Safari/537.36",
            setUserAgent() {},
            setPermissionRequestHandler(fn) { permRequestHandler = fn; },
            setPermissionCheckHandler(fn) { permCheckHandler = fn; },
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHost,
      onStatusChanged: () => {},
      onRevealRequested: () => {},
    });

    await mgr.runAction({ action: "navigate", url: "https://x.com/login", include_snapshot: false });
    assert.ok(createdWc);
    // Navigating alone must NOT eagerly attach CDP debugger
    assert.equal(createdWc.debugger.isAttached(), false);

    // Before user grants media permission, permission check returns false (so Chromium requests it)
    assert.equal(permCheckHandler(createdWc, "media", "https://x.com", {}), false);

    // Concurrent media requests for the same HTTPS origin deduplicate into ONE prompt and grant both
    const [g1, g2] = await Promise.all([
      new Promise((resolve) => permRequestHandler(createdWc, "media", resolve, { requestingUrl: "https://x.com/verify", mediaTypes: ["video"] })),
      new Promise((resolve) => permRequestHandler(createdWc, "media", resolve, { requestingUrl: "https://x.com/verify", mediaTypes: ["video"] })),
    ]);
    assert.equal(g1, true);
    assert.equal(g2, true);
    assert.equal(promptCalls, 1);
    assert.equal(permCheckHandler(createdWc, "media", "https://x.com", {}), true);

    // Non-HTTPS non-localhost origin is denied without prompting
    const insecureGranted = await new Promise((resolve) =>
      permRequestHandler(createdWc, "media", resolve, { requestingUrl: "http://evil.example/cam", mediaTypes: ["video"] })
    );
    assert.equal(insecureGranted, false);
    assert.equal(promptCalls, 1);

    // Clicking triggers lazy CDP attach for Input.*, but NEVER sends Runtime.enable
    await mgr.runAction({ action: "click", x: 100, y: 100, humanize: false });
    assert.equal(createdWc.debugger.isAttached(), true);
    assert.ok(!cdpMethods.includes("Runtime.enable"), "must never emit Runtime.enable anti-bot fingerprint");

    await mgr.shutdown();
  });

  it("aligns Sec-CH-UA and Accept-Language, keeps parked tabs natively visible, auto-detaches CDP, and surfaces human verification gates", async () => {
    const { EventEmitter } = await import("node:events");

    // 1. Pure helper contracts: Accept-Language & Sec-CH-UA alignment
    assert.equal(
      buildAcceptLanguageHeader(["zh-Hans-CN", "en-US"]),
      "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7"
    );
    assert.equal(
      buildAcceptLanguageHeader(["en-US", "zh-Hans-CN"]),
      "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7"
    );
    assert.equal(
      buildCleanSecChUa('"Electron";v="45", "Chromium";v="156", "Subwake";v="1"', {
        fullVersion: false,
        chromeVersion: "156.0.8078.75",
      }),
      '"Chromium";v="156"'
    );
    assert.equal(
      buildCleanSecChUa('"Not:A-Brand";v="8.0.0.0", "Electron";v="45.2.1", "Chromium";v="150.0.0.0"', {
        fullVersion: true,
        chromeVersion: "156.0.8078.75",
      }),
      '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.75"'
    );
    assert.equal(
      detectHumanVerificationChallenge({
        url: "https://example.com/dashboard",
        title: "Dashboard",
        text: "Welcome back to your account dashboard.",
        signals: { iframe_srcs: [] },
      }),
      null
    );
    const cfGate = detectHumanVerificationChallenge({
      url: "https://site.example/login",
      title: "Just a moment...",
      text: "Verify you are human by completing the action below. Cloudflare Ray ID: abc",
      signals: { has_turnstile: true, iframe_srcs: ["https://challenges.cloudflare.com/turnstile"] },
    });
    assert.equal(cfGate?.required, true);
    assert.equal(cfGate?.provider, "cloudflare_turnstile");

    // 2. Runtime behavior: parkingWin.showInactive(), onBeforeSendHeaders, native capturePage, CDP auto-detach, verification handoff
    let beforeSendHandler = null;
    const parkingOpts = [];
    let parkingShowInactiveCalls = 0;
    const reveals = [];
    let capturePageCalls = 0;
    let cdpScreenshotCalls = 0;
    let createdWc = null;

    class MockParkingWindow extends EventEmitter {
      constructor(opts) {
        super();
        parkingOpts.push(opts);
        this._destroyed = false;
        this.contentView = { addChildView() {}, removeChildView() {} };
      }
      isDestroyed() { return this._destroyed; }
      setIgnoreMouseEvents() {}
      showInactive() { parkingShowInactiveCalls += 1; }
      getContentSize() { return [1280, 800]; }
      setContentSize() {}
      destroy() { this._destroyed = true; }
    }

    class FidelityFakeWebContents extends EventEmitter {
      constructor() {
        super();
        this._url = "about:blank";
        this._title = "Challenge";
        this._destroyed = false;
        this._attached = false;
        this._ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.8078.75 Electron/45.2.1 Subwake/0.4.0 Safari/537.36";
        this._acceptLang = "";
        this.debugger = Object.assign(new EventEmitter(), {
          attach: () => { this._attached = true; },
          detach: () => { this._attached = false; },
          isAttached: () => this._attached,
          sendCommand: (method) => {
            if (method === "Page.captureScreenshot") cdpScreenshotCalls += 1;
            return Promise.resolve({});
          },
        });
      }
      isDestroyed() { return this._destroyed; }
      getUserAgent() { return this._ua; }
      setUserAgent(ua, al) { this._ua = ua; this._acceptLang = al || ""; }
      setWindowOpenHandler() {}
      getURL() { return this._url; }
      getTitle() { return this._title; }
      isLoading() { return false; }
      canGoBack() { return false; }
      canGoForward() { return false; }
      getZoomFactor() { return 1; }
      setZoomFactor() {}
      async capturePage() {
        capturePageCalls += 1;
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 1280, height: 800 }),
          toPNG: () => Buffer.from("NATIVE_PNG"),
          toJPEG: () => Buffer.from("NATIVE_JPG"),
        };
      }
      async loadURL(url) {
        this._url = url;
        queueMicrotask(() => {
          this.emit("did-start-navigation", {}, url, false, true);
          this.emit("did-navigate");
          this.emit("dom-ready");
          this.emit("did-finish-load");
        });
      }
      async executeJavaScript(script) {
        if (String(script).includes("_verification_signals")) {
          return {
            url: this._url,
            title: "Just a moment...",
            ready_state: "complete",
            viewport: { width: 1280, height: 800 },
            scroll: { x: 0, y: 0, max_x: 0, max_y: 0 },
            focused_ref: null,
            element_count: 0,
            elements: [],
            text: "Verify you are human. Cloudflare Ray ID: 1234",
            _verification_signals: {
              iframe_srcs: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform"],
              has_turnstile: true,
              has_cf_challenge: true,
              has_recaptcha: false,
              has_hcaptcha: false,
              has_arkose: false,
              has_aws_waf: false,
            },
          };
        }
        return {};
      }
      close() { this._destroyed = true; }
    }

    class FidelityFakeView {
      constructor() {
        this.webContents = new FidelityFakeWebContents();
        createdWc = this.webContents;
      }
      setBounds() {}
      getBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
      setVisible() {}
    }

    const fakeHost = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isVisible: () => true,
      contentView: { addChildView() {}, removeChildView() {} },
    };

    const mgr = createBuiltinBrowserManager({
      electron: {
        app: { getPreferredSystemLanguages: () => ["zh-Hans-CN", "en-US"] },
        BrowserWindow: MockParkingWindow,
        WebContentsView: FidelityFakeView,
        session: {
          fromPartition: () => ({
            getUserAgent: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.8078.75 Electron/45.2.1 Subwake/0.4.0 Safari/537.36",
            setUserAgent() {},
            setPermissionRequestHandler() {},
            setPermissionCheckHandler() {},
            webRequest: {
              onBeforeSendHeaders(fn) { beforeSendHandler = fn; },
            },
          }),
        },
        Menu: null,
        clipboard: null,
      },
      getDataDir: () => appRoot,
      getHostWindow: () => fakeHost,
      onStatusChanged: () => {},
      onRevealRequested: (req) => reveals.push(req),
      cdpIdleDetachMs: 35,
    });

    // Navigate with snapshot: triggers parkingWin.showInactive() AND human verification foreground handoff
    const navRes = await mgr.runAction({
      action: "navigate",
      url: "https://protected.example/login",
      include_snapshot: true,
    });
    assert.equal(parkingShowInactiveCalls, 1, "parking window must be mapped inactive so parked tabs stay natively visible");
    assert.equal(parkingOpts[0]?.title, "", "parking window must have empty title so OS window enumerators skip it");
    assert.equal(parkingOpts[0]?.opacity, 0);
    assert.equal(parkingOpts[0]?.skipTaskbar, true);
    assert.equal(parkingOpts[0]?.focusable, false);
    assert.equal(navRes.snapshot?.human_verification?.required, true);
    assert.equal(navRes.snapshot?.human_verification?.provider, "cloudflare_turnstile");
    assert.ok(
      reveals.some((r) => r.reason === "human_verification" && r.focus === true),
      `expected automatic foreground handoff reveal, got ${JSON.stringify(reveals)}`
    );

    // Header scrubbing aligns User-Agent, Sec-CH-UA, Sec-CH-UA-Full-Version-List, and Accept-Language
    let rewritten = null;
    beforeSendHandler(
      {
        requestHeaders: {
          "User-Agent": "Mozilla/5.0 Chrome/156.0.8078.75 Electron/45.2.1 Subwake/0.4.0 Safari/537.36",
          "Sec-CH-UA": '"Not:A-Brand";v="8", "Electron";v="45", "Chromium";v="156"',
          "Sec-CH-UA-Full-Version-List": '"Not:A-Brand";v="8.0.0.0", "Electron";v="45.2.1", "Chromium";v="156.0.8078.75"',
          "Accept-Language": "en-US",
        },
      },
      (res) => { rewritten = res.requestHeaders; }
    );
    assert.ok(!/Electron|Subwake/i.test(rewritten["User-Agent"]));
    assert.equal(rewritten["Sec-CH-UA"], '"Not:A-Brand";v="8", "Chromium";v="156"');
    assert.equal(rewritten["Sec-CH-UA-Full-Version-List"], '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.75"');
    assert.equal(rewritten["Accept-Language"], "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7");

    // Viewport screenshot on visible tab uses native wc.capturePage with ZERO CDP attach
    mgr.setViewport({ visible: true, x: 0, y: 0, width: 1280, height: 800 });
    const shot = await mgr.runAction({ action: "screenshot" });
    assert.equal(shot.ok, true);
    assert.equal(capturePageCalls, 1);
    assert.equal(cdpScreenshotCalls, 0);
    assert.equal(createdWc.debugger.isAttached(), false);

    // Clicking lazily attaches CDP, then idle timer auto-detaches it cleanly
    await mgr.runAction({ action: "click", x: 100, y: 100, humanize: false });
    assert.equal(createdWc.debugger.isAttached(), true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(createdWc.debugger.isAttached(), false, "CDP debugger must auto-detach after idle timeout");

    await mgr.shutdown();
  });
});
