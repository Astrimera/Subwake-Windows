"use strict";

/**
 * Pure human-like pointer, drag, scroll, and typing trajectory generators for
 * Subwake's built-in Chromium browser. Zero Electron dependencies so every
 * kinematic invariant can be verified directly under `node --test`.
 */

function clamp(val, min, max) {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

/**
 * Deterministic xorshift32 PRNG when a numeric seed is provided, or Math.random().
 */
function createRng(seed) {
  if (typeof seed !== "number" || !Number.isFinite(seed)) {
    return () => Math.random();
  }
  let s = (seed >>> 0) || 0x9e3779b9;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return (s >>> 0) / 0x100000000;
  };
}

/**
 * Minimum-jerk velocity profile (Flash & Hogan 1985):
 * starts smoothly from 0 speed, accelerates to mid-cruise, decelerates cleanly to 0.
 */
function minimumJerk(t) {
  const u = clamp(t, 0, 1);
  return u * u * u * (10 + u * (-15 + 6 * u));
}

function cubicBezier(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return (
    mt2 * mt * p0 +
    3 * mt2 * t * p1 +
    3 * mt * t2 * p2 +
    t2 * t * p3
  );
}

/**
 * Build a natural human-like mouse movement trajectory from (fromX, fromY) to (toX, toY).
 *
 * Properties:
 * - Cubic Bézier arc with perpendicular curvature scaled to travel distance
 * - Minimum-jerk S-curve speed profile (natural acceleration & deceleration)
 * - Subtle organic micro-tremor that smoothly tapers to zero at both endpoints
 * - Optional tiny natural overshoot + settle for longer movements (> 180px)
 * - Exact integer landing at (Math.round(toX), Math.round(toY)) on final step
 *
 * @param {{
 *   fromX: number;
 *   fromY: number;
 *   toX: number;
 *   toY: number;
 *   viewportWidth?: number;
 *   viewportHeight?: number;
 *   steps?: number;
 *   durationMs?: number;
 *   humanize?: boolean;
 *   overshoot?: boolean;
 *   arcFactor?: number;
 *   seed?: number;
 * }} opts
 * @returns {Array<{ x: number; y: number; delayMs: number; movementX: number; movementY: number }>}
 */
function buildHumanMousePath(opts) {
  const maxX = Math.max(1, Math.round(opts.viewportWidth || 1280) - 1);
  const maxY = Math.max(1, Math.round(opts.viewportHeight || 820) - 1);
  const startX = clamp(Number(opts.fromX) || 0, 0, maxX);
  const startY = clamp(Number(opts.fromY) || 0, 0, maxY);
  const targetX = clamp(Number(opts.toX) || 0, 0, maxX);
  const targetY = clamp(Number(opts.toY) || 0, 0, maxY);
  const endX = Math.round(targetX);
  const endY = Math.round(targetY);

  const dx = targetX - startX;
  const dy = targetY - startY;
  const dist = Math.hypot(dx, dy);

  if (opts.humanize === false || dist < 1.5) {
    return [
      {
        x: endX,
        y: endY,
        delayMs: 0,
        movementX: Math.round(endX - startX),
        movementY: Math.round(endY - startY),
      },
    ];
  }

  const rand = createRng(opts.seed);
  // Fitts's-law inspired duration: snappy yet unmistakably human (110ms..460ms)
  const autoDuration = clamp(Math.round(95 + Math.pow(dist, 0.58) * 9.5 + rand() * 35), 110, 460);
  const durationMs = clamp(
    typeof opts.durationMs === "number" ? Math.round(opts.durationMs) : autoDuration,
    40,
    3000
  );
  const autoSteps = clamp(Math.round(dist / 22) + 8, 8, 40);
  const steps = clamp(
    typeof opts.steps === "number" ? Math.round(opts.steps) : autoSteps,
    4,
    120
  );

  // Unit perpendicular vector for gentle human wrist curvature
  const nx = -dy / dist;
  const ny = dx / dist;
  const arcScale = typeof opts.arcFactor === "number" ? opts.arcFactor : 1.0;
  const sign = rand() < 0.5 ? -1 : 1;
  const curveMag = clamp(dist * (0.06 + rand() * 0.14) * arcScale, 3, 95) * sign;

  // Optional tiny micro-overshoot on longer moves (> 180px), then smooth settle
  const shouldOvershoot = opts.overshoot !== false && dist > 180 && rand() < 0.45;
  const overshootPx = shouldOvershoot ? clamp(3 + rand() * 7, 3, 10) : 0;
  const primaryEndX = clamp(targetX + (dx / dist) * overshootPx, 0, maxX);
  const primaryEndY = clamp(targetY + (dy / dist) * overshootPx, 0, maxY);

  const c1Frac = 0.22 + rand() * 0.16;
  const c2Frac = 0.62 + rand() * 0.2;
  const c1x = clamp(startX + dx * c1Frac + nx * curveMag * (0.7 + rand() * 0.5), 0, maxX);
  const c1y = clamp(startY + dy * c1Frac + ny * curveMag * (0.7 + rand() * 0.5), 0, maxY);
  const c2x = clamp(startX + dx * c2Frac + nx * curveMag * (0.3 + rand() * 0.5), 0, maxX);
  const c2y = clamp(startY + dy * c2Frac + ny * curveMag * (0.3 + rand() * 0.5), 0, maxY);

  const settleSteps = shouldOvershoot ? 3 : 0;
  const mainSteps = Math.max(4, steps - settleSteps);
  const points = [];
  let prevX = Math.round(startX);
  let prevY = Math.round(startY);
  const baseStepDelay = durationMs / (mainSteps + settleSteps);

  for (let i = 1; i <= mainSteps; i += 1) {
    const rawT = i / mainSteps;
    const eased = minimumJerk(rawT);
    const bx = cubicBezier(startX, c1x, c2x, primaryEndX, eased);
    const by = cubicBezier(startY, c1y, c2y, primaryEndY, eased);
    // Subtle micro-tremor peaking mid-flight and vanishing cleanly at endpoints
    const envelope = Math.sin(Math.PI * rawT);
    const tremor = Math.min(1.4, dist * 0.004) * envelope;
    const jx = (rand() - 0.5) * 2 * tremor;
    const jy = (rand() - 0.5) * 2 * tremor;
    const isFinal = i === mainSteps && settleSteps === 0;
    const x = isFinal ? endX : clamp(Math.round(bx + jx), 0, maxX);
    const y = isFinal ? endY : clamp(Math.round(by + jy), 0, maxY);
    // Slightly faster in middle, slightly slower near start & landing
    const speedFactor = 0.72 + 0.56 * Math.abs(rawT - 0.5) * 2;
    const delayMs = clamp(Math.round(baseStepDelay * speedFactor * (0.85 + rand() * 0.3)), 4, 45);
    points.push({
      x,
      y,
      delayMs,
      movementX: x - prevX,
      movementY: y - prevY,
    });
    prevX = x;
    prevY = y;
  }

  for (let s = 1; s <= settleSteps; s += 1) {
    const frac = minimumJerk(s / settleSteps);
    const isFinal = s === settleSteps;
    const x = isFinal ? endX : clamp(Math.round(primaryEndX + (endX - primaryEndX) * frac), 0, maxX);
    const y = isFinal ? endY : clamp(Math.round(primaryEndY + (endY - primaryEndY) * frac), 0, maxY);
    const delayMs = clamp(Math.round(14 + rand() * 14), 8, 35);
    points.push({
      x,
      y,
      delayMs,
      movementX: x - prevX,
      movementY: y - prevY,
    });
    prevX = x;
    prevY = y;
  }

  return points;
}

/**
 * Build a smooth human drag trajectory (lower curvature, no overshoot so drop targets
 * and sliders land accurately without snapping past boundaries).
 */
function buildHumanDragPath(opts) {
  const dist = Math.hypot((opts.toX || 0) - (opts.fromX || 0), (opts.toY || 0) - (opts.fromY || 0));
  const defaultDuration = clamp(Math.round(180 + Math.pow(dist, 0.62) * 11), 160, 750);
  const defaultSteps = clamp(Math.round(dist / 14) + 10, 10, 50);
  return buildHumanMousePath({
    ...opts,
    durationMs: typeof opts.durationMs === "number" ? opts.durationMs : defaultDuration,
    steps: typeof opts.steps === "number" ? opts.steps : defaultSteps,
    overshoot: false,
    arcFactor: typeof opts.arcFactor === "number" ? opts.arcFactor : 0.42,
  });
}

/**
 * Split a mouse wheel scroll into smooth human-like incremental wheel events whose
 * deltaX / deltaY sum equals the requested totals exactly.
 */
function buildHumanScrollChunks({ deltaX = 0, deltaY = 0, smooth = true, chunks, seed } = {}) {
  const totalX = Math.round(Number(deltaX) || 0);
  const totalY = Math.round(Number(deltaY) || 0);
  if (totalX === 0 && totalY === 0) return [];
  if (!smooth) {
    return [{ deltaX: totalX, deltaY: totalY, delayMs: 0 }];
  }
  const rand = createRng(seed);
  const magnitude = Math.max(Math.abs(totalX), Math.abs(totalY));
  const count = clamp(
    typeof chunks === "number" ? Math.round(chunks) : Math.round(magnitude / 95) + 3,
    3,
    18
  );
  const weights = [];
  let weightSum = 0;
  for (let i = 0; i < count; i += 1) {
    const t = (i + 0.5) / count;
    const w = 0.35 + Math.sin(Math.PI * t) * (0.85 + rand() * 0.2);
    weights.push(w);
    weightSum += w;
  }
  const out = [];
  let accX = 0;
  let accY = 0;
  for (let i = 0; i < count; i += 1) {
    const isLast = i === count - 1;
    const stepX = isLast ? totalX - accX : Math.round((totalX * weights[i]) / weightSum);
    const stepY = isLast ? totalY - accY : Math.round((totalY * weights[i]) / weightSum);
    accX += stepX;
    accY += stepY;
    if (stepX === 0 && stepY === 0 && !isLast) continue;
    out.push({
      deltaX: stepX,
      deltaY: stepY,
      delayMs: clamp(Math.round(14 + rand() * 18), 10, 40),
    });
  }
  if (out.length === 0) {
    out.push({ deltaX: totalX, deltaY: totalY, delayMs: 0 });
  }
  return out;
}

/**
 * Generate natural inter-keystroke delays (ms) for humanized typing.
 */
function buildHumanTypingDelays(text, { wpm = 115, seed } = {}) {
  const chars = Array.from(String(text || ""));
  if (chars.length === 0) return [];
  const rand = createRng(seed);
  const clampedWpm = clamp(Number(wpm) || 115, 35, 300);
  const meanMs = 60000 / (clampedWpm * 5);
  return chars.map((ch, idx) => {
    if (idx === 0) return clamp(Math.round(meanMs * (0.4 + rand() * 0.4)), 12, 80);
    let factor = 0.65 + rand() * 0.75;
    if (ch === " " || ch === "\n" || ch === "\t") factor *= 1.25;
    else if (/[.,!?;:()[\]{}"'`@#$%^&*+=<>/?\\|-]/.test(ch)) factor *= 1.35;
    return clamp(Math.round(meanMs * factor), 14, 180);
  });
}

module.exports = {
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanScrollChunks,
  buildHumanTypingDelays,
  clamp,
  minimumJerk,
};
