"use strict";

/**
 * First-principles biomechanical & Newtonian physics simulator for human mouse
 * movement, dragging, scrolling, clicking, and typing in Subwake's built-in browser.
 *
 * Zero Electron dependencies so every physical & kinematic invariant can be verified
 * directly under `node --test`.
 *
 * Physical & motor-control laws modeled at dt = 2ms (500 Hz internal integration,
 * sampled at realistic ~95-125 Hz USB mouse HID polling intervals):
 *
 * 1. Human Neuromuscular Actuator (first-order muscle activation lag tau_m ~ 22-38ms)
 *    with Harris-Wolpert signal-dependent motor noise (noise scales with muscle force).
 * 2. Real Mousepad Stribeck Friction:
 *    - Static friction breakaway threshold (F_static > F_kinetic) on launch & micro-stops
 *    - Smooth Stribeck transition to kinetic sliding friction + viscous hand/pad damping
 *    - Elevated normal force & damping during button-held drag (`dragMode`)
 * 3. Persistent Human Hand Instability:
 *    - Continuous Ornstein-Uhlenbeck colored force drift (hand unsteadiness)
 *    - Band-limited 8-12 Hz physiological wrist micro-tremor
 *    - Natural forearm/wrist pivot perpendicular curvature force
 * 4. Delayed Closed-Loop Visual Feedback (tau_vis ~ 60-105ms):
 *    - Initial open-loop ballistic impulse + underdamped delayed braking produces
 *      high-probability (~80% on medium/long moves) natural momentum overshoot
 *    - Followed by continuous closed-loop visual micro-corrections (1-3 organic
 *      corrective homing submovements overcoming stiction) until settled on target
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
 * Standard normal sample N(0, 1) via Box-Muller transform.
 */
function sampleNormal(rand) {
  const u1 = Math.max(1e-7, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Right-skewed lognormal sample matching human motor latency & dwell distributions.
 */
function sampleLognormal(rand, median, sigma, min, max) {
  const z = clamp(sampleNormal(rand), -3, 3);
  return clamp(median * Math.exp(z * sigma), min, max);
}

/**
 * Minimum-jerk C2 primitive (kept exported for compatibility & reference).
 */
function minimumJerk(t) {
  const u = clamp(t, 0, 1);
  return u * u * u * (10 + u * (-15 + 6 * u));
}

/**
 * Asymmetric human aiming progress helper (kept exported for tests & callers).
 */
function humanVelocityProgress(t, skew = 1.32) {
  const u = clamp(t, 0, 1);
  const warped = 1 - Math.pow(1 - u, clamp(skew, 0.85, 1.85));
  return minimumJerk(warped);
}

/**
 * Pick a natural human click point inside an element's bounding rect.
 * Uses a 2D truncated Gaussian biased gently toward the cursor approach vector
 * while staying safely inside element margins so small targets never miss.
 */
function pickHumanPointInRect(rect, opts = {}) {
  const [left, top, rawW, rawH] = rect;
  const w = Math.max(1, Number(rawW) || 1);
  const h = Math.max(1, Number(rawH) || 1);
  const maxX = Math.max(1, Math.round(opts.viewportWidth || 1280) - 1);
  const maxY = Math.max(1, Math.round(opts.viewportHeight || 820) - 1);
  const rand = createRng(opts.seed);

  const cx = left + w * 0.5;
  const cy = top + h * 0.5;

  if (w < 8 && h < 8) {
    return {
      x: clamp(Math.round(cx), 1, maxX),
      y: clamp(Math.round(cy), 1, maxY),
    };
  }

  const marginX = Math.min(w * 0.24, Math.max(2, w * 0.14 + 2));
  const marginY = Math.min(h * 0.24, Math.max(2, h * 0.14 + 2));
  const usableHalfW = Math.max(0, w * 0.5 - marginX);
  const usableHalfH = Math.max(0, h * 0.5 - marginY);

  let biasX = 0;
  let biasY = 0;
  if (typeof opts.fromX === "number" && typeof opts.fromY === "number") {
    const adx = opts.fromX - cx;
    const ady = opts.fromY - cy;
    const adist = Math.hypot(adx, ady);
    if (adist > 12) {
      biasX = (adx / adist) * Math.min(usableHalfW * 0.22, 14);
      biasY = (ady / adist) * Math.min(usableHalfH * 0.18, 6);
    }
  }

  const sigmaX = Math.min(usableHalfW * 0.44, 24);
  const sigmaY = Math.min(usableHalfH * 0.44, 12);
  const offX = clamp(biasX + sampleNormal(rand) * sigmaX, -usableHalfW, usableHalfW);
  const offY = clamp(biasY + sampleNormal(rand) * sigmaY, -usableHalfH, usableHalfH);

  return {
    x: clamp(Math.round(cx + offX), 1, maxX),
    y: clamp(Math.round(cy + offY), 1, maxY),
  };
}

/**
 * Generate realistic biomechanical click timing parameters (ms) and optional
 * 1px finger micro-slip during mouse button depression.
 */
function sampleHumanClickTimings({ targetWidth = 48, targetHeight = 32, clickCount = 1, seed } = {}) {
  const rand = createRng(seed);
  const minDim = Math.min(Number(targetWidth) || 48, Number(targetHeight) || 32);
  const sizeFactor = minDim < 20 ? 1.28 : minDim > 80 ? 0.85 : 1.0;
  const preClickMs = Math.round(sampleLognormal(rand, 48 * sizeFactor, 0.34, 20, 155));

  const presses = [];
  for (let c = 0; c < clamp(clickCount, 1, 3); c += 1) {
    const holdMedian = c === 0 ? 76 : 62;
    const holdMs = Math.round(sampleLognormal(rand, holdMedian, 0.26, 36, 160));
    const afterMs =
      c < clickCount - 1
        ? Math.round(sampleLognormal(rand, 88, 0.25, 48, 170))
        : 0;
    const canSlip = minDim >= 24 && rand() < 0.35;
    const slipX = canSlip ? (rand() < 0.5 ? -1 : 1) : 0;
    const slipY = canSlip && rand() < 0.55 ? (rand() < 0.65 ? 1 : -1) : 0;
    presses.push({ holdMs, afterMs, slipX, slipY });
  }

  return { preClickMs, presses };
}

/**
 * First-principles Newtonian + biomechanical human mouse physics engine.
 *
 * Integrates mouse motion under:
 *   m * dv/dt = F_muscle(t) + F_wristArc(t) + F_instability(t) + F_tremor(t) + F_friction(v)
 *   tau_m * dF_muscle/dt = u_control(delayed_state) + noise_signalDependent - F_muscle
 *
 * Units: pixels (px) and seconds (s).
 *
 * @param {{
 *   fromX: number;
 *   fromY: number;
 *   toX: number;
 *   toY: number;
 *   viewportWidth?: number;
 *   viewportHeight?: number;
 *   targetWidth?: number;
 *   targetHeight?: number;
 *   prevAngle?: number;
 *   steps?: number;
 *   durationMs?: number;
 *   humanize?: boolean;
 *   overshoot?: boolean;
 *   arcFactor?: number;
 *   dragMode?: boolean;
 *   seed?: number;
 * }} opts
 * @returns {Array<{ x: number; y: number; delayMs: number; movementX: number; movementY: number; tMs?: number }>}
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

  const dx0 = targetX - startX;
  const dy0 = targetY - startY;
  const dist0 = Math.hypot(dx0, dy0);

  if (opts.humanize === false || dist0 < 1.5) {
    return [
      {
        x: endX,
        y: endY,
        delayMs: 0,
        movementX: Math.round(endX - startX),
        movementY: Math.round(endY - startY),
        tMs: 0,
      },
    ];
  }

  const rand = createRng(opts.seed);
  const isDrag = Boolean(opts.dragMode);
  const allowOvershoot = !isDrag && opts.overshoot !== false;
  const forceOvershoot = !isDrag && opts.overshoot === true;

  // Direction unit vectors
  const ux0 = dx0 / dist0;
  const uy0 = dy0 / dist0;
  const nx0 = -uy0;
  const ny0 = ux0;
  const moveAngle = Math.atan2(dy0, dx0);

  // Fitts's Law index of difficulty -> informs natural muscle urgency & target duration
  const effTargetW = clamp(
    Math.min(Number(opts.targetWidth) || 44, Number(opts.targetHeight) || 44),
    10,
    180
  );
  const fittsId = Math.log2(dist0 / effTargetW + 1);

  // Target time budget (seconds): realistic brisk human hand, scaled cleanly by Fitts's ID
  const defaultTotalMs = Math.round(
    sampleLognormal(
      rand,
      isDrag
        ? 210 + fittsId * 82 + Math.pow(dist0, 0.45) * 4.2
        : 85 + fittsId * 62 + Math.pow(dist0, 0.44) * 3.4,
      0.14,
      isDrag ? 170 : 120,
      isDrag ? 780 : 620
    )
  );
  const desiredDurationMs = clamp(
    typeof opts.durationMs === "number" ? Math.round(opts.durationMs) : defaultTotalMs,
    60,
    3000
  );

  // ==========================================================================
  // 1. Physical Mouse + Mousepad + Hand Parameters (real physical units: px, s)
  // ==========================================================================
  const mass = 0.92 + rand() * 0.18; // mouse + coupled hand effective inertia
  // Stribeck friction: pressing down during drag increases normal force ~1.65x
  const normalScale = isDrag ? 1.65 : 1.0;
  const frictionKinetic = (340 + rand() * 190) * normalScale; // px/s^2 equivalent sliding friction
  const frictionStatic = frictionKinetic * (1.38 + rand() * 0.24); // higher breakaway stiction!
  const stribeckVel = 28 + rand() * 16; // px/s transition from stiction to sliding
  const viscousDamping = (isDrag ? 8.2 : 4.4) + rand() * 1.6; // s^-1 muscle + pad viscous drag

  // First-order neuromuscular force lag (18-30ms for crisp human wrist/forearm muscles)
  const muscleTau = (isDrag ? 0.026 : 0.018) + rand() * 0.011;

  // High-probability natural overshoot (~84-88% on medium/long moves, ~58% on short 40-100px moves):
  // Real humans overshoot because of (a) imperfect open-loop ballistic distance/gain estimation +
  // (b) muscle activation lag & residual delayed visuomotor braking!
  let willOvershoot = false;
  if (forceOvershoot && dist0 > 20) {
    willOvershoot = true;
  } else if (allowOvershoot) {
    const overshootProb = dist0 > 180 ? 0.86 : dist0 > 85 ? 0.80 : dist0 > 35 ? 0.58 : 0.30;
    willOvershoot = rand() < overshootProb;
  }

  // Imperfect open-loop ballistic aim point (humans don't have laser-exact open-loop motor gain!):
  // - When overshooting: ballistic motor plan aims ~4-22px past target + subtle lateral scatter
  // - When non-overshooting free move: often slightly undershoots short/lateral then micro-corrects
  // - In drag mode: tight critically-damped tracking right onto target (zero wild overshoot)
  let ballisticAimX = targetX;
  let ballisticAimY = targetY;
  let plannedOvershootPx = 0;
  if (willOvershoot) {
    plannedOvershootPx = clamp(
      sampleLognormal(rand, 3.2 + Math.pow(dist0, 0.56) * 0.42, 0.32, 3.5, 22),
      3.5,
      22
    );
    const latScatter = sampleNormal(rand) * clamp(1.6 + dist0 * 0.014, 1.6, 12);
    ballisticAimX = clamp(targetX + ux0 * plannedOvershootPx + nx0 * latScatter, 0, maxX);
    ballisticAimY = clamp(targetY + uy0 * plannedOvershootPx + ny0 * latScatter, 0, maxY);
  } else if (!isDrag && dist0 > 55 && rand() < 0.7) {
    // Slight ballistic undershoot + lateral offset -> triggers natural forward micro-adjustment!
    const underMag = clamp(sampleLognormal(rand, 4.0 + dist0 * 0.014, 0.28, 3, 15), 3, 15);
    const latScatter = sampleNormal(rand) * clamp(1.6 + dist0 * 0.011, 1.6, 9);
    ballisticAimX = clamp(targetX - ux0 * underMag + nx0 * latScatter, 0, maxX);
    ballisticAimY = clamp(targetY - uy0 * underMag + ny0 * latScatter, 0, maxY);
  }

  // Natural closed-loop stiffness (omega_n) & damping ratio (zeta) calibrated to Fitts's time budget:
  // Shorter flicks use stiffer wrist muscles (higher omega_n), long arm sweeps use lower omega_n.
  const targetBallisticSec = clamp((desiredDurationMs / 1000) * (isDrag ? 0.72 : 0.56), 0.1, 0.42);
  const baseOmega = clamp(3.65 / targetBallisticSec, isDrag ? 8.8 : 11.2, isDrag ? 16.0 : 22.0);
  const naturalFreq = baseOmega * (0.93 + rand() * 0.14);
  const zetaBallistic = isDrag
    ? 1.12 + rand() * 0.12
    : willOvershoot
      ? 0.90 + rand() * 0.11
      : 1.0 + rand() * 0.09;
  const kpBase = mass * naturalFreq * naturalFreq;
  const kdBase = Math.max(1.2, 2 * mass * zetaBallistic * naturalFreq - viscousDamping);

  // Delayed visuomotor feedback buffer (human visual loop lag ~56-88ms; shorter in drag)
  // + Cerebellar forward internal model (efference copy tracks arm state at ~91-97% accuracy,
  // leaving a subtle physical lag that works together with muscleTau to create natural overshoot!)
  const dt = 0.002; // 2ms (500 Hz) fixed physics timestep
  const visualDelaySec = (isDrag ? 30 + rand() * 14 : 56 + rand() * 30) / 1000;
  const delaySteps = Math.max(1, Math.round(visualDelaySec / dt));
  const efferenceAcc = isDrag
    ? 0.975
    : willOvershoot
      ? (dist0 > 500 ? 0.93 : 0.91) + rand() * 0.045
      : 0.96 + rand() * 0.03;

  // Smooth agonist motor-unit recruitment duration (shifts peak speed cleanly into ~30-38% of move)
  const recruitSec = isDrag
    ? clamp(targetBallisticSec * 0.34, 0.055, 0.115)
    : clamp(targetBallisticSec * 0.28, 0.042, 0.095);

  // Wrist/forearm biomechanics arc force (curves the ballistic sweep organically)
  const arcScale = typeof opts.arcFactor === "number" ? opts.arcFactor : isDrag ? 0.22 : 1.0;
  // Right-handed wrist pivot naturally arcs slightly downward on horizontal sweeps
  const horizontalBias = Math.abs(ux0) > 0.6 ? (ny0 > 0 ? 0.62 : 0.38) : 0.5;
  const wristSign = rand() < horizontalBias ? 1 : -1;
  const wristArcCoeff = clamp((0.42 + rand() * 0.58) * arcScale, 0, 1.4) * wristSign;
  const sCurveInflection = !isDrag && dist0 > 170 && rand() < 0.3 ? -1 : 1;

  // Optional initial momentum bias from previous movement direction (`prevAngle`)
  let prevCarryX = 0;
  let prevCarryY = 0;
  if (typeof opts.prevAngle === "number" && Number.isFinite(opts.prevAngle) && !isDrag) {
    let diff = opts.prevAngle - moveAngle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    if (Math.abs(diff) < Math.PI * 0.72) {
      const carryMag = clamp(dist0 * (0.085 + rand() * 0.06), 14, 68);
      prevCarryX = Math.cos(opts.prevAngle) * carryMag;
      prevCarryY = Math.sin(opts.prevAngle) * carryMag;
    }
  }

  // Persistent hand instability (Ornstein-Uhlenbeck colored neuromuscular drift + 8-12 Hz tremor)
  const ouTau = 0.07 + rand() * 0.05; // 70-120ms correlation time (smooth muscular drift)
  const ouSigma = isDrag ? 380 + rand() * 200 : 720 + rand() * 420; // px/s^2 continuous drift
  const signalNoiseGain = isDrag ? 0.055 : 0.115; // Harris-Wolpert noise proportional to force!
  const tremorFreqX = 8.0 + rand() * 3.8;
  const tremorFreqY = 8.4 + rand() * 3.8;
  const tremorPhaseX = rand() * Math.PI * 2;
  const tremorPhaseY = rand() * Math.PI * 2;
  const tremorForceBase = isDrag ? 200 + rand() * 120 : 380 + rand() * 260;

  // ==========================================================================
  // 2. Closed-Loop Physics Integration (Ballistic Launch -> Overshoot -> Continuous Micro-Adjustments)
  // ==========================================================================
  let x = startX;
  let y = startY;
  let vx = 0;
  let vy = 0;
  let fxMuscle = 0;
  let fyMuscle = 0;
  let ouX = sampleNormal(rand) * 180;
  let ouY = sampleNormal(rand) * 180;

  // Ring buffer for delayed visual perception of cursor position & velocity
  const histX = new Float64Array(delaySteps + 1);
  const histY = new Float64Array(delaySteps + 1);
  const histVx = new Float64Array(delaySteps + 1);
  const histVy = new Float64Array(delaySteps + 1);
  histX.fill(startX);
  histY.fill(startY);
  let histIdx = 0;

  // Submovement phase state:
  // "ballistic": initial impulse + cerebellar-predicted transport toward ballisticAim (naturally overshoots!)
  // "homing": continuous closed-loop visual micro-adjustments (corrective wrist tugs overcoming stiction)
  let phase = "ballistic";
  let passedBallisticPeak = false;
  let peakSpeedSeen = 0;
  let homingStartTime = 0;
  let microPulseCooldown = 0;
  let microPulseTimer = 0;
  let microPulseFx = 0;
  let microPulseFy = 0;
  let microAdjustments = 0;
  let settleAccum = 0;
  // Physiological static-friction tension ramp (finger steadily increases tangential
  // force against mousepad stiction whenever error persists at low speed)
  let stictionIntX = 0;
  let stictionIntY = 0;

  // Slight perceptual offset during early homing that sharpens continuously as eyes fixate target
  let eyeBiasX = sampleNormal(rand) * (isDrag ? 0.4 : 2.6);
  let eyeBiasY = sampleNormal(rand) * (isDrag ? 0.4 : 2.6);

  // Allow enough physics time to complete ballistic flight + overshoot turnaround + micro-homing
  const simMaxTime = Math.max(0.55, Math.min(1.6, (desiredDurationMs / 1000) * 1.65 + 0.28));
  const maxSimSteps = Math.ceil(simMaxTime / dt);
  const rawTrace = [{ t: 0, x, y, vx: 0, vy: 0 }];

  for (let step = 1; step <= maxSimSteps; step += 1) {
    const t = step * dt;

    // Delayed visual perception + cerebellar efference-copy internal state estimate
    const delayedSlot = (histIdx + 1) % (delaySteps + 1);
    const rawVisX = histX[delayedSlot];
    const rawVisY = histY[delayedSlot];
    const rawVisVx = histVx[delayedSlot];
    const rawVisVy = histVy[delayedSlot];
    const visX = efferenceAcc * x + (1 - efferenceAcc) * rawVisX;
    const visY = efferenceAcc * y + (1 - efferenceAcc) * rawVisY;
    const visVx = efferenceAcc * vx + (1 - efferenceAcc) * rawVisVx;
    const visVy = efferenceAcc * vy + (1 - efferenceAcc) * rawVisVy;

    const trueErrX = targetX - x;
    const trueErrY = targetY - y;
    const trueErr = Math.hypot(trueErrX, trueErrY);
    const speed = Math.hypot(vx, vy);
    if (speed > peakSpeedSeen) peakSpeedSeen = speed;

    // Check transition from ballistic transport into continuous visual micro-adjustment homing
    if (phase === "ballistic") {
      const projPx = (x - startX) * ux0 + (y - startY) * uy0;
      const projFrac = projPx / Math.max(1, dist0);
      const alongVel = vx * ux0 + vy * uy0;
      if (projFrac > 0.52) passedBallisticPeak = true;

      const aimDistNow = Math.hypot(ballisticAimX - x, ballisticAimY - y);
      // For overshooting moves, let the hand physically cross target and decelerate into its
      // natural overshoot apex instead of aborting early before reaching the target!
      const reachedOvershootApex =
        willOvershoot &&
        projPx > dist0 + Math.max(2.5, plannedOvershootPx * 0.62) &&
        (alongVel < Math.max(165, peakSpeedSeen * 0.14) || aimDistNow < 5.5);
      const passedAimTooFar =
        willOvershoot && projPx > dist0 + Math.max(9, plannedOvershootPx * 1.15);
      const reachedAim =
        !willOvershoot && passedBallisticPeak && aimDistNow < Math.max(7, dist0 * 0.055);
      const stalledNearEnd =
        passedBallisticPeak &&
        t > recruitSec + 0.06 &&
        speed < 60 &&
        (!willOvershoot || projPx > dist0 + 1.5);
      const timedOutBallistic = t > Math.max(0.32, targetBallisticSec * 1.9);

      if (
        reachedOvershootApex ||
        passedAimTooFar ||
        reachedAim ||
        stalledNearEnd ||
        timedOutBallistic
      ) {
        phase = "homing";
        homingStartTime = t;
        // Brief realistic visual fixation pause before corrective micro-tug (12-30ms)
        microPulseCooldown = isDrag ? 0.004 : 0.012 + rand() * 0.022;
      }
    }

    // ========================================================================
    // Compute Human Neural Motor Command u = (uxCmd, uyCmd)
    // ========================================================================
    let uxCmd = 0;
    let uyCmd = 0;

    if (phase === "ballistic") {
      const aimErrX = ballisticAimX - visX;
      const aimErrY = ballisticAimY - visY;
      const aimErr = Math.hypot(aimErrX, aimErrY);

      // Smooth agonist muscle recruitment curve -> authentic static-friction breakaway & bell velocity!
      const launchRamp = 0.08 + 0.92 * minimumJerk(clamp(t / recruitSec, 0, 1));
      uxCmd = (kpBase * aimErrX - kdBase * visVx) * launchRamp;
      uyCmd = (kpBase * aimErrY - kdBase * visVy) * launchRamp;

      // Blend early departure momentum from previous movement angle (co-articulated arm inertia)
      if ((prevCarryX !== 0 || prevCarryY !== 0) && t < 0.14) {
        const carryEnv = Math.exp(-t / 0.055);
        uxCmd += prevCarryX * kpBase * 0.75 * carryEnv;
        uyCmd += prevCarryY * kpBase * 0.75 * carryEnv;
      }

      // Natural forearm/wrist pivot arc force perpendicular to travel (curves the trajectory!)
      const progressFrac = clamp(1 - aimErr / Math.max(1, dist0), 0, 1);
      const arcEnvelope = Math.sin(Math.PI * progressFrac);
      const sFlip = sCurveInflection < 0 && progressFrac > 0.58 ? -0.55 : 1.0;
      const arcForce =
        wristArcCoeff *
        sFlip *
        arcEnvelope *
        Math.min(12000, 620 + speed * 2.8 + dist0 * 6.5);
      uxCmd += nx0 * arcForce;
      uyCmd += ny0 * arcForce;
    } else {
      // CONTINUOUS MICRO-ADJUSTMENT & VISUAL HOMING PHASE
      const homingElapsed = t - homingStartTime;
      // Eye fixation sharpens over ~90ms so early pullback can slightly miss/curve -> real micro-homing!
      const eyeDecay = Math.exp(-homingElapsed / 0.068);
      const curTargetX = targetX + eyeBiasX * eyeDecay;
      const curTargetY = targetY + eyeBiasY * eyeDecay;

      // Close-focus visual feedback (higher precision, still subtle visual delay)
      const hErrX = curTargetX - (0.82 * x + 0.18 * rawVisX);
      const hErrY = curTargetY - (0.82 * y + 0.18 * rawVisY);
      const hErr = Math.hypot(hErrX, hErrY);

      // Progressive muscle stiffening as the hand zeroes in on the exact pixel
      const urgency = clamp(1 + homingElapsed * 3.8, 1, 3.4);
      const homeOmega = clamp(naturalFreq * (isDrag ? 1.2 : 1.22) * Math.sqrt(urgency), 13, 28);
      const homeZeta = isDrag ? 1.14 : 0.92 + Math.min(0.36, homingElapsed * 1.6);
      const kpHome = mass * homeOmega * homeOmega;
      const kdHome = Math.max(1.2, 2 * mass * homeZeta * homeOmega - viscousDamping);

      // Build tangential finger tension when mousepad stiction pins the mouse close to target;
      // bleed tension smoothly as soon as mouse breaks free & moves!
      if (hErr > 0.45 && speed < 35) {
        const rampRate = frictionStatic * (isDrag ? 8.5 : 10.5);
        stictionIntX = clamp(
          stictionIntX + (hErrX / Math.max(0.8, hErr)) * rampRate * dt,
          -frictionStatic * 2.4,
          frictionStatic * 2.4
        );
        stictionIntY = clamp(
          stictionIntY + (hErrY / Math.max(0.8, hErr)) * rampRate * dt,
          -frictionStatic * 2.4,
          frictionStatic * 2.4
        );
      } else {
        const bleed = Math.exp(-dt / 0.022);
        stictionIntX *= bleed;
        stictionIntY *= bleed;
      }

      uxCmd = kpHome * hErrX - kdHome * (0.88 * vx + 0.12 * rawVisVx) + stictionIntX;
      uyCmd = kpHome * hErrY - kdHome * (0.88 * vy + 0.12 * rawVisVy) + stictionIntY;

      // Discrete micro-adjustment tug impulses to overcome mousepad static friction & fine-tune aim!
      // Produces genuine stick-slip / multi-micro-nudge homing instead of sterile exponential glide
      if (microPulseTimer > 0) {
        microPulseTimer -= dt;
        uxCmd += microPulseFx;
        uyCmd += microPulseFy;
      } else if (microPulseCooldown > 0) {
        microPulseCooldown -= dt;
      } else if (hErr > 0.9 && hErr < 36 && speed < 185 && microAdjustments < 6) {
        microAdjustments += 1;
        const dirX = hErrX / hErr;
        const dirY = hErrY / hErr;
        const pNx = -dirY;
        const pNy = dirX;
        // Early micro-tug has slight angular imperfection -> creates a subtle 2nd micro-correction!
        const aimNoise =
          !isDrag && microAdjustments === 1 && hErr > 4.5
            ? sampleNormal(rand) * 0.28
            : sampleNormal(rand) * 0.09;
        const pulseMag =
          frictionStatic * (1.32 + rand() * 0.44) + hErr * (isDrag ? 26 : 44);
        microPulseFx = (dirX + pNx * aimNoise) * pulseMag;
        microPulseFy = (dirY + pNy * aimNoise) * pulseMag;
        microPulseTimer = 0.018 + rand() * 0.014; // 18-32ms micro-tug burst
        microPulseCooldown = 0.022 + rand() * 0.02; // visual verification gap before next nudge
      }
    }

    // Smooth physiological muscle force saturation (scales naturally with arm sweep distance)
    const maxMuscleForce = isDrag
      ? clamp(16000 + dist0 * 35, 16000, 48000)
      : clamp(24000 + dist0 * 80, 26000, 96000);
    const cmdMag = Math.hypot(uxCmd, uyCmd);
    if (cmdMag > maxMuscleForce) {
      const s = maxMuscleForce / cmdMag;
      uxCmd *= s;
      uyCmd *= s;
    }

    // ========================================================================
    // Harris-Wolpert Signal-Dependent Motor Noise (instability scales with force!)
    // ========================================================================
    const sdNoiseStd = cmdMag * signalNoiseGain * (phase === "homing" ? 0.55 : 1.0);
    const sdX = sampleNormal(rand) * sdNoiseStd;
    const sdY = sampleNormal(rand) * sdNoiseStd;

    // First-order muscle activation filter: dF/dt = (u + sdNoise - F) / tau_m
    const alphaMuscle = dt / (muscleTau + dt);
    fxMuscle += (uxCmd + sdX - fxMuscle) * alphaMuscle;
    fyMuscle += (uyCmd + sdY - fyMuscle) * alphaMuscle;

    // ========================================================================
    // Continuous Hand Instability (Ornstein-Uhlenbeck drift + 8-12 Hz tremor)
    // ========================================================================
    const ouDecay = Math.exp(-dt / ouTau);
    const ouStepStd = ouSigma * Math.sqrt(Math.max(0, 1 - ouDecay * ouDecay));
    ouX = ouX * ouDecay + sampleNormal(rand) * ouStepStd;
    ouY = ouY * ouDecay + sampleNormal(rand) * ouStepStd;

    // Dampen hand instability gently right as finger locks onto target (< 4px)
    const instabGain = phase === "homing" ? clamp(trueErr / 14, 0.14, 0.72) : 1.0;
    const fTremorX =
      tremorForceBase * instabGain * Math.sin(2 * Math.PI * tremorFreqX * t + tremorPhaseX);
    const fTremorY =
      tremorForceBase * instabGain * Math.sin(2 * Math.PI * tremorFreqY * t + tremorPhaseY);

    const fAppliedX = fxMuscle + ouX * instabGain + fTremorX;
    const fAppliedY = fyMuscle + ouY * instabGain + fTremorY;

    // ========================================================================
    // Mousepad Stribeck Friction (Static Stiction + Kinetic Sliding + Viscous Drag)
    // ========================================================================
    let ax = 0;
    let ay = 0;
    const appliedMag = Math.hypot(fAppliedX, fAppliedY);

    if (speed < 4.0) {
      // Static friction regime: mouse stays pinned until human muscle force exceeds F_static!
      if (appliedMag <= frictionStatic) {
        vx *= 0.45;
        vy *= 0.45;
        ax = 0;
        ay = 0;
      } else {
        // Breaks static friction cleanly in direction of applied force
        const netMag = appliedMag - frictionKinetic;
        const uxF = fAppliedX / appliedMag;
        const uyF = fAppliedY / appliedMag;
        ax = (uxF * netMag - viscousDamping * vx) / mass;
        ay = (uyF * netMag - viscousDamping * vy) / mass;
      }
    } else {
      // Smooth Stribeck kinetic friction opposing velocity + viscous damping
      const vRatio = speed / stribeckVel;
      const fCoulomb =
        frictionKinetic + (frictionStatic - frictionKinetic) * Math.exp(-vRatio * vRatio);
      const fricX = -(vx / speed) * fCoulomb - viscousDamping * vx;
      const fricY = -(vy / speed) * fCoulomb - viscousDamping * vy;
      ax = (fAppliedX + fricX) / mass;
      ay = (fAppliedY + fricY) / mass;
    }

    // Semi-implicit Euler integration (rock-solid energy stability for stiff springs & friction)
    const prevVx = vx;
    const prevVy = vy;
    vx += ax * dt;
    vy += ay * dt;

    // Prevent friction over-reversal across zero velocity inside a single 2ms step
    if (prevVx * vx < 0 && Math.abs(prevVx) < frictionStatic * dt * 1.5 && Math.abs(fAppliedX) < frictionStatic) {
      vx = 0;
    }
    if (prevVy * vy < 0 && Math.abs(prevVy) < frictionStatic * dt * 1.5 && Math.abs(fAppliedY) < frictionStatic) {
      vy = 0;
    }

    x = clamp(x + vx * dt, 0, maxX);
    y = clamp(y + vy * dt, 0, maxY);

    // Zero velocity component if mouse hits viewport boundary
    if (x <= 0 || x >= maxX) vx *= 0.1;
    if (y <= 0 || y >= maxY) vy *= 0.1;

    // Record into delayed visual ring buffer
    histIdx = (histIdx + 1) % (delaySteps + 1);
    histX[histIdx] = x;
    histY[histIdx] = y;
    histVx[histIdx] = vx;
    histVy[histIdx] = vy;

    rawTrace.push({ t, x, y, vx, vy });

    // Convergence check: settled stably on target!
    const nextErr = Math.hypot(targetX - x, targetY - y);
    const nextSpeed = Math.hypot(vx, vy);
    if (phase === "homing" && nextErr < 1.15 && nextSpeed < 40) {
      settleAccum += dt;
      if (settleAccum >= 0.012) break;
    } else {
      settleAccum = 0;
    }
  }

  // Smooth final micro-capture bridge if physics ended within a few pixels due to maxSimSteps
  const lastRaw = rawTrace[rawTrace.length - 1];
  const residualDist = Math.hypot(targetX - lastRaw.x, targetY - lastRaw.y);
  if (residualDist > 0.6) {
    const bridgeSteps = clamp(Math.ceil(residualDist / 1.8), 3, 18);
    const bridgeDur = bridgeSteps * 0.006;
    for (let b = 1; b <= bridgeSteps; b += 1) {
      const frac = minimumJerk(b / bridgeSteps);
      rawTrace.push({
        t: lastRaw.t + frac * bridgeDur,
        x: clamp(lastRaw.x + (targetX - lastRaw.x) * frac, 0, maxX),
        y: clamp(lastRaw.y + (targetY - lastRaw.y) * frac, 0, maxY),
        vx: 0,
        vy: 0,
      });
    }
  }

  // ==========================================================================
  // 3. Resample 500 Hz Physical Trace at Realistic USB Mouse HID Polling Cadence
  // ==========================================================================
  const simTotalSec = Math.max(0.04, rawTrace[rawTrace.length - 1].t);
  // Honor explicit durationMs accurately, or scale smoothly toward desiredDurationMs
  const timeScale =
    typeof opts.durationMs === "number"
      ? (desiredDurationMs / 1000) / simTotalSec
      : clamp((desiredDurationMs / 1000) / simTotalSec, 0.72, 1.32);
  const finalDurationMs = clamp(Math.round(simTotalSec * timeScale * 1000), 45, 3000);

  const pollIntervalMs = isDrag ? 9.5 : 8.5; // ~105-120 Hz realistic HID polling
  const autoSamples = clamp(Math.round(finalDurationMs / pollIntervalMs), 12, 82);
  const sampleCount = clamp(
    typeof opts.steps === "number" ? Math.round(opts.steps) : autoSamples,
    5,
    140
  );

  // Generate realistic uneven HID sample timestamps (7-12ms USB polling jitter)
  const rawIntervals = [];
  let intervalSum = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const jitter = 0.78 + rand() * 0.44;
    rawIntervals.push(jitter);
    intervalSum += jitter;
  }

  const sampled = [];
  let traceCursor = 0;
  let elapsedMs = 0;
  let emittedMs = 0;
  let prevX = Math.round(startX);
  let prevY = Math.round(startY);

  for (let i = 0; i < sampleCount; i += 1) {
    const dtMs = (rawIntervals[i] / intervalSum) * finalDurationMs;
    elapsedMs += dtMs;
    const isFinal = i === sampleCount - 1;
    const simT = isFinal ? simTotalSec : clamp((elapsedMs / finalDurationMs) * simTotalSec, 0, simTotalSec);

    while (traceCursor < rawTrace.length - 2 && rawTrace[traceCursor + 1].t < simT) {
      traceCursor += 1;
    }
    const a = rawTrace[traceCursor];
    const b = rawTrace[Math.min(rawTrace.length - 1, traceCursor + 1)];
    const span = Math.max(1e-6, b.t - a.t);
    const alpha = clamp((simT - a.t) / span, 0, 1);

    const x = isFinal ? endX : clamp(Math.round(a.x + (b.x - a.x) * alpha), 0, maxX);
    const y = isFinal ? endY : clamp(Math.round(a.y + (b.y - a.y) * alpha), 0, maxY);
    const mx = x - prevX;
    const my = y - prevY;
    const delayMs = clamp(Math.round(dtMs), 4, 45);

    // Keep realistic brief static-friction launch / micro-adjustment pauses by folding
    // redundant zero-movement ticks into the prior sample's dwell (capped at 48ms)
    if (mx === 0 && my === 0 && sampled.length > 0 && (!isFinal || (prevX === endX && prevY === endY))) {
      const prevSample = sampled[sampled.length - 1];
      const nextDelay = clamp(prevSample.delayMs + delayMs, 4, 48);
      emittedMs += nextDelay - prevSample.delayMs;
      prevSample.delayMs = nextDelay;
      prevSample.tMs = emittedMs;
      continue;
    }

    emittedMs += delayMs;
    sampled.push({
      x,
      y,
      delayMs,
      movementX: mx,
      movementY: my,
      tMs: emittedMs,
    });
    prevX = x;
    prevY = y;
  }

  if (sampled.length === 0) {
    return [
      {
        x: endX,
        y: endY,
        delayMs: 0,
        movementX: endX - Math.round(startX),
        movementY: endY - Math.round(startY),
        tMs: 0,
      },
    ];
  }

  return sampled;
}

/**
 * Build a smooth human drag trajectory: higher normal force (static/kinetic friction),
 * stronger muscular damping, zero wild overshoot so sliders & drop targets land accurately.
 */
function buildHumanDragPath(opts) {
  const dist = Math.hypot((opts.toX || 0) - (opts.fromX || 0), (opts.toY || 0) - (opts.fromY || 0));
  const defaultDuration = clamp(Math.round(195 + Math.pow(dist, 0.58) * 11.5), 175, 800);
  return buildHumanMousePath({
    ...opts,
    durationMs: typeof opts.durationMs === "number" ? opts.durationMs : defaultDuration,
    overshoot: false,
    dragMode: true,
    arcFactor: typeof opts.arcFactor === "number" ? opts.arcFactor : 0.24,
  });
}

/**
 * Split a mouse wheel scroll into realistic momentum-wheel chunks:
 * quick flick spin-up -> peak scroll impulse -> exponential inertia decay tail
 * with progressively wider inter-tick intervals, preserving exact integer deltas.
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
    typeof chunks === "number" ? Math.round(chunks) : Math.round(magnitude / 75) + 4,
    4,
    22
  );

  const weights = [];
  let weightSum = 0;
  const decay = 2.4 + rand() * 0.8;
  for (let i = 0; i < count; i += 1) {
    const t = (i + 0.35) / count;
    const impulse = Math.pow(t, 0.55) * Math.exp(-decay * t);
    const w = (0.08 + impulse) * (0.86 + rand() * 0.28);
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
    const frac = i / Math.max(1, count - 1);
    const baseDelay = 11 + frac * 18;
    out.push({
      deltaX: stepX,
      deltaY: stepY,
      delayMs: clamp(Math.round(baseDelay * (0.82 + rand() * 0.36)), 9, 44),
    });
  }
  if (out.length === 0) {
    out.push({ deltaX: totalX, deltaY: totalY, delayMs: 0 });
  }
  return out;
}

/**
 * Generate natural inter-keystroke delays (ms) for humanized typing using
 * right-skewed lognormal timing + punctuation/bigram rhythm variation.
 */
function buildHumanTypingDelays(text, { wpm = 115, seed } = {}) {
  const chars = Array.from(String(text || ""));
  if (chars.length === 0) return [];
  const rand = createRng(seed);
  const clampedWpm = clamp(Number(wpm) || 115, 35, 300);
  const meanMs = 60000 / (clampedWpm * 5);
  return chars.map((ch, idx) => {
    if (idx === 0) return Math.round(sampleLognormal(rand, meanMs * 0.55, 0.25, 14, 90));
    const prev = chars[idx - 1];
    let mult = 1.0;
    if (ch === prev) mult *= 0.82;
    else if (ch === " " || ch === "\n" || ch === "\t") mult *= 1.24;
    else if (/[.,!?;:()[\]{}"'`@#$%^&*+=<>/?\\|-]/.test(ch)) mult *= 1.38;
    else if (/[A-Z]/.test(ch)) mult *= 1.15;
    return Math.round(sampleLognormal(rand, meanMs * mult, 0.28, 16, 220));
  });
}

module.exports = {
  buildHumanMousePath,
  buildHumanDragPath,
  buildHumanScrollChunks,
  buildHumanTypingDelays,
  pickHumanPointInRect,
  sampleHumanClickTimings,
  sampleLognormal,
  clamp,
  minimumJerk,
  humanVelocityProgress,
};
