"use strict";

/**
 * First-principles biomechanical & Newtonian physics simulator for human mouse
 * movement, dragging, scrolling, clicking, and typing in Subwake's built-in browser.
 *
 * Zero Electron dependencies so every physical & kinematic invariant can be verified
 * directly under `node --test`.
 *
 * Physical & motor-control laws modeled at dt = 2ms (500 Hz internal integration
 * AND default 500 Hz USB mouse HID reporting with realistic 1-3ms scheduling jitter
 * and optical CPI pixel quantization):
 *
 * 1. Human Neuromuscular Actuator (first-order muscle activation lag tau_m ~ 18-30ms)
 *    with Harris-Wolpert signal-dependent motor noise (noise scales with muscle force).
 * 2. Real Mousepad Stribeck Friction:
 *    - Static friction breakaway threshold (F_static > F_kinetic) on launch & micro-stops
 *    - Smooth Stribeck transition to kinetic sliding friction + viscous hand/pad damping
 *    - Elevated normal force & damping during button-held drag (`dragMode`)
 * 3. Multi-Band Physiological Hand Jitter & Tremor (visible at integer pixel scale):
 *    - Low-frequency neuromuscular hand wander (2-4.2 Hz colored OU lateral drift)
 *    - Non-stationary 8-12.4 Hz physiological wrist micro-tremor (breathing amplitude/phase)
 *    - High-frequency 19-34 Hz fingertip / mousepad micro-texture jitter
 *    - Natural forearm/wrist pivot perpendicular curvature force
 * 4. Delayed Closed-Loop Visual Feedback (tau_vis ~ 56-88ms):
 *    - Initial open-loop ballistic impulse + underdamped delayed braking produces
 *      high-probability (~80-86% on medium/long moves) natural momentum overshoot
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
  // Murmur3 fmix32 avalanche so consecutive small integer seeds are statistically independent on call #1
  let s = (Math.floor(seed) >>> 0) ^ 0x9e3779b9;
  s = Math.imul(s ^ (s >>> 16), 0x85ebca6b) >>> 0;
  s = Math.imul(s ^ (s >>> 13), 0xc2b2ae35) >>> 0;
  s = ((s ^ (s >>> 16)) >>> 0) || 0x9e3779b9;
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
 * Create a persistent human Motor Persona for a browser session so every move
 * shares consistent handedness, mousepad friction, base speed, tremor peak
 * frequency, wrist arc habit, and a slowly drifting attention/fatigue rhythm.
 */
function createMousePersona(seed) {
  const rand = createRng(seed);
  return {
    handedness: rand() < 0.88 ? "right" : "left",
    speedScale: clamp(sampleLognormal(rand, 1.0, 0.11, 0.80, 1.24), 0.80, 1.24),
    padFrictionScale: clamp(0.84 + rand() * 0.36, 0.84, 1.20),
    gripDampingScale: clamp(0.88 + rand() * 0.26, 0.88, 1.14),
    tremorFreqBase: 8.3 + rand() * 3.5, // individual 8.3-11.8 Hz wrist tremor peak
    tremorGain: clamp(0.78 + rand() * 0.52, 0.78, 1.30),
    overshootBias: clamp(0.82 + rand() * 0.38, 0.82, 1.20),
    wristArcBias: clamp(0.78 + rand() * 0.44, 0.78, 1.22),
    fatiguePhase: rand() * Math.PI * 2,
    moveCount: 0,
  };
}

/**
 * Biomechanical two-link forearm/wrist directional anisotropy:
 * horizontal wrist flexion/extension is brisker and cleaner than vertical
 * finger-push/elbow-pull sweeps; the natural pronation-supination diagonal is
 * smoother than the awkward cross-diagonal.
 */
function computeDirectionalAnisotropy(angle, handedness = "right") {
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  const horiz = cosA * cosA; // 1 on horizontal, 0 on vertical
  const vert = sinA * sinA; // 1 on vertical, 0 on horizontal
  // Right-handed natural diagonal: bottom-left <-> top-right (cosA*sinA < 0 in screen coords)
  const naturalSign = handedness === "left" ? 1 : -1;
  const diagAlignment = clamp(2 * cosA * sinA * naturalSign, -1, 1);

  const durationScale = clamp(1.0 - 0.07 * horiz + 0.09 * vert - 0.05 * diagAlignment, 0.86, 1.18);
  const lateralWanderScale = clamp(1.0 - 0.08 * horiz + 0.20 * vert - 0.08 * diagAlignment, 0.84, 1.28);
  const curvatureScale = clamp(1.0 - 0.10 * diagAlignment + 0.08 * horiz, 0.85, 1.22);
  return { durationScale, lateralWanderScale, curvatureScale };
}

/**
 * Pick a natural human click point inside an element's bounding rect.
 * Uses a 2D truncated Gaussian biased gently toward the cursor approach vector
 * (and naturally left-of-center for wide text inputs/textareas where humans start reading)
 * while staying safely inside element margins so small targets never miss.
 */
function pickHumanPointInRect(rect, opts = {}) {
  const [left, top, rawW, rawH] = rect;
  const w = Math.max(1, Number(rawW) || 1);
  const h = Math.max(1, Number(rawH) || 1);
  const maxX = Math.max(1, Math.round(opts.viewportWidth || 1280) - 1);
  const maxY = Math.max(1, Math.round(opts.viewportHeight || 820) - 1);
  const rand = createRng(opts.seed);

  const tag = typeof opts.tag === "string" ? opts.tag.toLowerCase() : "";
  const inputType = typeof opts.inputType === "string" ? opts.inputType.toLowerCase() : "";
  const nonTextInputTypes = new Set([
    "range",
    "checkbox",
    "radio",
    "button",
    "submit",
    "reset",
    "color",
    "file",
    "image",
    "hidden",
  ]);
  const isTextField =
    (tag === "textarea" || (tag === "input" && !nonTextInputTypes.has(inputType))) && w >= 88;
  const cx = isTextField
    ? left + w * (0.24 + rand() * 0.20)
    : left + w * 0.5;
  const cy = top + h * 0.5;

  if (w < 8 && h < 8) {
    return {
      x: clamp(Math.round(left + w * 0.5), 1, maxX),
      y: clamp(Math.round(cy), 1, maxY),
    };
  }

  const marginX = Math.min(w * 0.24, Math.max(2, w * 0.14 + 2));
  const marginY = Math.min(h * 0.24, Math.max(2, h * 0.14 + 2));
  const minSafeX = left + marginX;
  const maxSafeX = left + w - marginX;
  const usableHalfW = Math.max(0, w * 0.5 - marginX);
  const usableHalfH = Math.max(0, h * 0.5 - marginY);

  let biasX = 0;
  let biasY = 0;
  if (typeof opts.fromX === "number" && typeof opts.fromY === "number") {
    const adx = opts.fromX - cx;
    const ady = opts.fromY - cy;
    const adist = Math.hypot(adx, ady);
    if (adist > 12) {
      biasX = (adx / adist) * Math.min(usableHalfW * (isTextField ? 0.12 : 0.22), 14);
      biasY = (ady / adist) * Math.min(usableHalfH * 0.18, 6);
    }
  }

  const sigmaX = Math.min(usableHalfW * (isTextField ? 0.28 : 0.44), 24);
  const sigmaY = Math.min(usableHalfH * 0.44, 12);
  const pickedX = clamp(cx + biasX + sampleNormal(rand) * sigmaX, minSafeX, maxSafeX);
  const offY = clamp(biasY + sampleNormal(rand) * sigmaY, -usableHalfH, usableHalfH);

  return {
    x: clamp(Math.round(pickedX), 1, maxX),
    y: clamp(Math.round(cy + offY), 1, maxY),
  };
}

/**
 * Generate realistic biomechanical click timing parameters (ms) and optional
 * 1px index-finger micro-slip during mouse button depression.
 */
function sampleHumanClickTimings({
  targetWidth = 48,
  targetHeight = 32,
  clickCount = 1,
  handedness = "right",
  seed,
} = {}) {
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
    const canSlip = minDim >= 24 && rand() < 0.42;
    // Right-handed index-finger press force naturally tilts gently down-right (+x, +y)
    const rightBiasX = handedness === "left" ? 0.38 : 0.64;
    const slipX = canSlip && rand() < 0.75 ? (rand() < rightBiasX ? 1 : -1) : 0;
    const slipY = canSlip && rand() < 0.72 ? (rand() < 0.74 ? 1 : -1) : 0;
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
  const persona = opts.persona && typeof opts.persona === "object" ? opts.persona : null;
  const handedness = persona?.handedness === "left" ? "left" : "right";
  let attentionWave = 1.0;
  if (persona) {
    if (typeof persona.moveCount === "number") persona.moveCount += 1;
    const phase = (Number(persona.moveCount) || 0) * 0.34 + (Number(persona.fatiguePhase) || 0);
    attentionWave = 1.0 + 0.075 * Math.sin(phase);
  }
  const personaSpeed = clamp(Number(persona?.speedScale) || 1.0, 0.78, 1.28) * attentionWave;
  const personaFriction = clamp(Number(persona?.padFrictionScale) || 1.0, 0.80, 1.25);
  const personaDamping = clamp(Number(persona?.gripDampingScale) || 1.0, 0.84, 1.18);
  const personaOvershoot = clamp(Number(persona?.overshootBias) || 1.0, 0.78, 1.25);
  const personaArc = clamp(Number(persona?.wristArcBias) || 1.0, 0.75, 1.28);
  const personaTremorGain = clamp(Number(persona?.tremorGain) || 1.0, 0.72, 1.38);

  // Direction unit vectors & biomechanical arm/wrist directional anisotropy
  const ux0 = dx0 / dist0;
  const uy0 = dy0 / dist0;
  const nx0 = -uy0;
  const ny0 = ux0;
  const moveAngle = Math.atan2(dy0, dx0);
  const aniso = computeDirectionalAnisotropy(moveAngle, handedness);

  // Fitts's Law index of difficulty -> informs natural muscle urgency & target duration
  const effTargetW = clamp(
    Math.min(Number(opts.targetWidth) || 44, Number(opts.targetHeight) || 44),
    10,
    180
  );
  const fittsId = Math.log2(dist0 / effTargetW + 1);

  // Target time budget (ms): realistic human hand scaled by Fitts's Law, anisotropy & persona
  const baseMedianMs =
    (isDrag
      ? 240 + fittsId * 90 + Math.pow(dist0, 0.48) * 5.2
      : 120 + fittsId * 74 + Math.pow(dist0, 0.48) * 4.6) *
    aniso.durationScale /
    personaSpeed;
  const defaultTotalMs = Math.round(
    sampleLognormal(
      rand,
      baseMedianMs,
      0.14,
      isDrag ? 200 : 145,
      isDrag ? 1020 : 880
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
  const normalScale = (isDrag ? 1.65 : 1.0) * personaFriction;
  const frictionKinetic = (340 + rand() * 190) * normalScale; // px/s^2 equivalent sliding friction
  const frictionStatic = frictionKinetic * (1.38 + rand() * 0.24); // higher breakaway stiction!
  const stribeckVel = 28 + rand() * 16; // px/s transition from stiction to sliding
  const viscousDamping = ((isDrag ? 8.2 : 4.4) + rand() * 1.6) * personaDamping; // s^-1 muscle + pad viscous drag

  // First-order neuromuscular force lag (18-30ms for crisp human wrist/forearm muscles)
  const muscleTau = (isDrag ? 0.026 : 0.018) + rand() * 0.011;

  // High-probability natural overshoot (~84-88% on medium/long moves, ~58% on short 40-100px moves):
  // Real humans overshoot because of (a) imperfect open-loop ballistic distance/gain estimation +
  // (b) muscle activation lag & residual delayed visuomotor braking!
  let willOvershoot = false;
  if (forceOvershoot && dist0 > 20) {
    willOvershoot = true;
  } else if (allowOvershoot) {
    const baseProb = dist0 > 180 ? 0.86 : dist0 > 85 ? 0.80 : dist0 > 35 ? 0.58 : 0.30;
    willOvershoot = rand() < clamp(baseProb * personaOvershoot, 0.15, 0.94);
  }

  // Imperfect open-loop ballistic aim point (humans don't have laser-exact open-loop motor gain!):
  // - When overshooting: ballistic motor plan aims ~4-22px past target + subtle lateral scatter
  // - When non-overshooting free move: often slightly undershoots short/lateral then micro-corrects
  // - In drag mode: tight critically-damped tracking with optional tiny 1-3px alignment settle
  let ballisticAimX = targetX;
  let ballisticAimY = targetY;
  let plannedOvershootPx = 0;
  if (willOvershoot) {
    plannedOvershootPx = clamp(
      sampleLognormal(rand, (3.2 + Math.pow(dist0, 0.56) * 0.42) * personaOvershoot, 0.32, 3.5, 22),
      3.5,
      22
    );
    const latScatter =
      sampleNormal(rand) * clamp((1.6 + dist0 * 0.014) * aniso.lateralWanderScale, 1.6, 13);
    ballisticAimX = clamp(targetX + ux0 * plannedOvershootPx + nx0 * latScatter, 0, maxX);
    ballisticAimY = clamp(targetY + uy0 * plannedOvershootPx + ny0 * latScatter, 0, maxY);
  } else if (!isDrag && dist0 > 55 && rand() < 0.7) {
    // Slight ballistic undershoot + lateral offset -> triggers natural forward micro-adjustment!
    const underMag = clamp(sampleLognormal(rand, 4.0 + dist0 * 0.014, 0.28, 3, 15), 3, 15);
    const latScatter =
      sampleNormal(rand) * clamp((1.6 + dist0 * 0.011) * aniso.lateralWanderScale, 1.6, 9);
    ballisticAimX = clamp(targetX - ux0 * underMag + nx0 * latScatter, 0, maxX);
    ballisticAimY = clamp(targetY - uy0 * underMag + ny0 * latScatter, 0, maxY);
  } else if (isDrag && dist0 > 180 && rand() < 0.38) {
    // Controlled 1.5-2.8px drag alignment settle (strictly bounded <= 3px so sliders never overshoot wildly)
    const dragMicroOver = 1.4 + rand() * 1.4;
    const dragLat = sampleNormal(rand) * 1.1;
    ballisticAimX = clamp(targetX + ux0 * dragMicroOver + nx0 * dragLat, 0, maxX);
    ballisticAimY = clamp(targetY + uy0 * dragMicroOver + ny0 * dragLat, 0, maxY);
  }

  // Meyer Multi-Submovement Wrist-Reposition Waypoint for long cross-screen sweeps (> 560px):
  // ~28% of long free sweeps exhibit a natural mid-way wrist-reposition / visual re-lock dip
  // before accelerating into the final precision approach (breaks single-bell-curve uniformity!).
  const useTwoStageSweep =
    !isDrag &&
    opts.submovement !== false &&
    dist0 > 560 &&
    rand() < 0.28;
  let midWaypointX = targetX;
  let midWaypointY = targetY;
  if (useTwoStageSweep) {
    const midFrac = 0.60 + rand() * 0.16;
    const midLat = sampleNormal(rand) * clamp(12 + dist0 * 0.016, 12, 26);
    midWaypointX = clamp(startX + dx0 * midFrac + nx0 * midLat, 2, maxX - 2);
    midWaypointY = clamp(startY + dy0 * midFrac + ny0 * midLat, 2, maxY - 2);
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

  // Smooth agonist motor-unit recruitment duration (shifts peak speed cleanly into ~28-38% of move;
  // in drag mode, slightly gentler "grip-test" initial breakaway confirming item engagement!)
  const recruitSec = isDrag
    ? clamp(targetBallisticSec * 0.42, 0.068, 0.145)
    : clamp(targetBallisticSec * 0.28, 0.042, 0.095);

  // Wrist/forearm biomechanics arc force (curves the ballistic sweep organically)
  const arcScale =
    (typeof opts.arcFactor === "number" ? opts.arcFactor : isDrag ? 0.26 : 1.0) *
    personaArc *
    aniso.curvatureScale;
  // Right-handed wrist pivot naturally arcs slightly downward on horizontal sweeps; left-handed mirrors
  const downwardProb = handedness === "left" ? 0.38 : 0.65;
  const horizontalBias = Math.abs(ux0) > 0.6 ? (ny0 > 0 ? downwardProb : 1 - downwardProb) : 0.5;
  const wristSign = rand() < horizontalBias ? 1 : -1;
  const wristArcCoeff = clamp((0.42 + rand() * 0.58) * arcScale, 0, 1.45) * wristSign;
  const sCurveInflection = !isDrag && dist0 > 170 && rand() < 0.34 ? -1 : 1;

  // Optional initial momentum bias from previous movement direction (`prevAngle`)
  let prevCarryX = 0;
  let prevCarryY = 0;
  if (typeof opts.prevAngle === "number" && Number.isFinite(opts.prevAngle) && !isDrag) {
    let diff = opts.prevAngle - moveAngle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    if (Math.abs(diff) < Math.PI * 0.72) {
      const carryMag = clamp(dist0 * (0.11 + rand() * 0.06), 18, 76);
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
  // "reposition": optional Meyer primary wrist-reposition sweep on long moves (>560px)
  // "ballistic": initial impulse + cerebellar-predicted transport toward ballisticAim (naturally overshoots!)
  // "homing": continuous closed-loop visual micro-adjustments (corrective wrist tugs overcoming stiction)
  let phase = useTwoStageSweep ? "reposition" : "ballistic";
  let ballisticStartTime = 0;
  let passedBallisticPeak = false;
  let peakSpeedSeen = 0;
  let homingStartTime = 0;
  let microPulseCooldown = 0;
  let microPulseTimer = 0;
  let microPulseFx = 0;
  let microPulseFy = 0;
  let microAdjustments = 0;
  let settleAccum = 0;
  let prevAx = 0;
  let prevAy = 0;
  // Physiological static-friction tension ramp (finger steadily increases tangential
  // force against mousepad stiction whenever error persists at low speed)
  let stictionIntX = 0;
  let stictionIntY = 0;

  // Slight perceptual offset during early homing that sharpens continuously as eyes fixate target
  let eyeBiasX = sampleNormal(rand) * (isDrag ? 0.4 : 2.6);
  let eyeBiasY = sampleNormal(rand) * (isDrag ? 0.4 : 2.6);

  // Allow enough physics time to complete submovements + overshoot turnaround + micro-homing
  const simMaxTime = Math.max(
    0.85,
    Math.min(2.45, (desiredDurationMs / 1000) * 1.8 + (useTwoStageSweep ? 0.58 : 0.35))
  );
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

    // Check Meyer multi-submovement transition: reposition -> ballistic -> homing
    if (phase === "reposition") {
      const projPx = (x - startX) * ux0 + (y - startY) * uy0;
      const projFrac = projPx / Math.max(1, dist0);
      const midDistNow = Math.hypot(midWaypointX - x, midWaypointY - y);
      const reachedMid =
        midDistNow < clamp(dist0 * 0.075, 32, 58) ||
        projFrac > 0.72 ||
        t > Math.max(0.24, targetBallisticSec * 0.92);
      if (reachedMid) {
        phase = "ballistic";
        ballisticStartTime = t;
        passedBallisticPeak = false;
      }
    } else if (phase === "ballistic") {
      const ballisticElapsed = t - ballisticStartTime;
      const projPx = (x - startX) * ux0 + (y - startY) * uy0;
      const projFrac = projPx / Math.max(1, dist0);
      const alongVel = vx * ux0 + vy * uy0;
      if (projFrac > (ballisticStartTime > 0 ? 0.78 : 0.52)) passedBallisticPeak = true;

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
        ballisticElapsed > recruitSec + 0.06 &&
        speed < 60 &&
        (!willOvershoot || projPx > dist0 + 1.5);
      const timedOutBallistic = ballisticElapsed > Math.max(0.32, targetBallisticSec * 1.9);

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

    if (phase === "reposition") {
      // Primary wrist-reposition submovement aiming at intermediate waypoint (creates organic
      // mid-flight velocity modulation on long cross-screen sweeps without dead-stopping)
      const midErrX = midWaypointX - visX;
      const midErrY = midWaypointY - visY;
      const launchRamp = 0.08 + 0.92 * minimumJerk(clamp(t / recruitSec, 0, 1));
      uxCmd = (kpBase * 0.92 * midErrX - kdBase * 1.14 * visVx) * launchRamp;
      uyCmd = (kpBase * 0.92 * midErrY - kdBase * 1.14 * visVy) * launchRamp;

      if ((prevCarryX !== 0 || prevCarryY !== 0) && t < 0.14) {
        const carryEnv = Math.exp(-t / 0.055);
        uxCmd += prevCarryX * kpBase * 0.75 * carryEnv;
        uyCmd += prevCarryY * kpBase * 0.75 * carryEnv;
      }

      const progressFrac = clamp(((x - startX) * ux0 + (y - startY) * uy0) / Math.max(1, dist0), 0, 1);
      const arcEnvelope = Math.sin(Math.PI * progressFrac);
      const arcForce =
        wristArcCoeff *
        arcEnvelope *
        Math.min(10000, 520 + speed * 2.4 + dist0 * 5.2);
      uxCmd += nx0 * arcForce;
      uyCmd += ny0 * arcForce;
    } else if (phase === "ballistic") {
      const aimErrX = ballisticAimX - visX;
      const aimErrY = ballisticAimY - visY;
      const aimErr = Math.hypot(aimErrX, aimErrY);

      // Smooth agonist muscle recruitment curve -> authentic static-friction breakaway & bell velocity!
      // When transitioning from a Meyer wrist-reposition submovement, briefly dip command gain (~34ms)
      // so velocity organically troughs before accelerating into the final precision approach.
      const launchRamp =
        ballisticStartTime > 0
          ? 0.36 + 0.64 * minimumJerk(clamp((t - ballisticStartTime) / 0.036, 0, 1))
          : 0.08 + 0.92 * minimumJerk(clamp(t / recruitSec, 0, 1));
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
    // Mousepad Stribeck Friction + 2/3 Power Law Curvature-Velocity Coupling
    // (Lacquaniti-Terzuolo-Viviani: hand naturally slows slightly through tighter bends)
    // ========================================================================
    let ax = 0;
    let ay = 0;
    const appliedMag = Math.hypot(fAppliedX, fAppliedY);
    const instKappa =
      speed > 65
        ? Math.abs(vx * prevAy - vy * prevAx) / (speed * speed * speed + 28000)
        : 0;
    const curvBrake = 1 + clamp(instKappa * 130, 0, 0.42);
    const effViscous = viscousDamping * curvBrake;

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
        ax = (uxF * netMag - effViscous * vx) / mass;
        ay = (uyF * netMag - effViscous * vy) / mass;
      }
    } else {
      // Smooth Stribeck kinetic friction opposing velocity + curvature-coupled viscous damping
      const vRatio = speed / stribeckVel;
      const fCoulomb =
        frictionKinetic + (frictionStatic - frictionKinetic) * Math.exp(-vRatio * vRatio);
      const fricX = -(vx / speed) * fCoulomb - effViscous * vx;
      const fricY = -(vy / speed) * fCoulomb - effViscous * vy;
      ax = (fAppliedX + fricX) / mass;
      ay = (fAppliedY + fricY) / mass;
    }
    prevAx = ax;
    prevAy = ay;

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
  // 2.5 Four-Band Physiological Hand Jitter & Tremor Superposition (at 500 Hz)
  //     Band 1: 2-4 Hz colored OU hand wander (scaled by directional anisotropy & persona)
  //     Band 2: 8-12 Hz non-stationary wrist tremor (+ small-target isometric aiming tension)
  //     Band 3: 19-34 Hz cloth-pad / fingertip micro-jitter
  //     Band 4: Optical diagonal quantization / mousepad cloth-weave micro-texture slip
  //     All bands enveloped smoothly to 0 at exact start and final 24ms target lock.
  // ==========================================================================
  const simTotalSec = Math.max(0.04, rawTrace[rawTrace.length - 1].t);
  const jitterScale = clamp(
    typeof opts.jitterFactor === "number" ? opts.jitterFactor : 1.0,
    0,
    2.5
  );
  if (jitterScale > 0 && rawTrace.length >= 6 && dist0 >= 12) {
    const wanderTau = 0.085 + rand() * 0.055;
    const wanderAmp =
      (isDrag ? 0.72 : 1.55) *
      jitterScale *
      personaTremorGain *
      aniso.lateralWanderScale *
      clamp(Math.sqrt(dist0 / 280), 0.48, 1.35);
    const tremorFreqBase = clamp(
      Number(persona?.tremorFreqBase) || 8.2 + rand() * 4.2,
      7.5,
      13.0
    ); // 8.2 - 12.4 Hz physiological wrist tremor (consistent per session persona)
    const tremorModFreq = 1.4 + rand() * 1.5; // slow amplitude breathing
    const tremorModPhase = rand() * Math.PI * 2;
    const tremorAmpBase =
      (isDrag ? 0.44 : 0.88) *
      jitterScale *
      personaTremorGain *
      clamp(Math.sqrt(dist0 / 220), 0.55, 1.25);
    const microTau = 0.011 + rand() * 0.006; // ~19-34 Hz fingertip / mousepad texture
    const microAmp = (isDrag ? 0.22 : 0.44) * jitterScale * (0.75 + 0.25 * personaTremorGain);

    let wanderN = 0;
    let wanderT = 0;
    let microN = 0;
    let microT = 0;
    let tremorPhase = rand() * Math.PI * 2;
    let freqDrift = 0;

    for (let k = 1; k < rawTrace.length - 1; k += 1) {
      const cur = rawTrace[k];
      const prev = rawTrace[k - 1];
      const segDt = clamp(cur.t - prev.t, 0.001, 0.02);

      // Local instantaneous tangent & normal vectors (fallback to chord direction near pauses)
      const spd = Math.hypot(cur.vx, cur.vy);
      const tx = spd > 18 ? cur.vx / spd : ux0;
      const ty = spd > 18 ? cur.vy / spd : uy0;
      const lnx = -ty;
      const lny = tx;
      const distToEnd = Math.hypot(targetX - cur.x, targetY - cur.y);

      // Evolve Band 1: 2-4 Hz colored OU hand wander
      const wDecay = Math.exp(-segDt / wanderTau);
      const wStep = wanderAmp * Math.sqrt(Math.max(0, 1 - wDecay * wDecay));
      wanderN = wanderN * wDecay + sampleNormal(rand) * wStep;
      wanderT = wanderT * wDecay + sampleNormal(rand) * (wStep * 0.22);

      // Evolve Band 2: non-stationary 8-12.4 Hz wrist tremor (drifting frequency, breathing amplitude,
      // + subtle isometric muscle co-contraction tremor boost when homing onto tiny targets < 28px)
      const fDecay = Math.exp(-segDt / 0.16);
      freqDrift =
        freqDrift * fDecay +
        sampleNormal(rand) * 1.1 * Math.sqrt(Math.max(0, 1 - fDecay * fDecay));
      const instFreq = clamp(tremorFreqBase + freqDrift, 7.2, 13.8);
      tremorPhase += 2 * Math.PI * instFreq * segDt;
      const breath =
        0.62 + 0.52 * (0.5 + 0.5 * Math.sin(2 * Math.PI * tremorModFreq * cur.t + tremorModPhase));
      const precisionTenseBoost = !isDrag && effTargetW < 28 && distToEnd < 52 ? 1.26 : 1.0;
      const tremN = Math.sin(tremorPhase) * tremorAmpBase * breath * precisionTenseBoost;
      const tremT =
        Math.cos(tremorPhase * 1.07 + 0.6) *
        tremorAmpBase *
        breath *
        precisionTenseBoost *
        (isDrag ? 0.1 : 0.22);

      // Evolve Band 3: 19-34 Hz cloth-pad / optical micro-jitter
      const mDecay = Math.exp(-segDt / microTau);
      const mStep = microAmp * Math.sqrt(Math.max(0, 1 - mDecay * mDecay));
      microN = microN * mDecay + sampleNormal(rand) * mStep;
      microT = microT * mDecay + sampleNormal(rand) * (mStep * 0.2);

      // Band 4: Optical diagonal quantization / mousepad cloth-weave micro-texture perturbation
      const textureN =
        spd > 180 &&
        Math.abs(tx) > 0.22 &&
        Math.abs(ty) > 0.22 &&
        rand() < 0.08 * clamp(jitterScale, 0, 1.5)
          ? (rand() < 0.5 ? -1 : 1) * (0.28 + rand() * 0.22) * clamp(jitterScale, 0, 1.6)
          : 0;

      // Smooth boundary envelope: zero at t=0 and smoothly locked to 0 in final 24ms landing
      const startEnv = minimumJerk(clamp(cur.t / 0.028, 0, 1));
      const endEnv = minimumJerk(clamp((simTotalSec - cur.t) / 0.024, 0, 1));
      const nearEndScale = isDrag
        ? clamp(distToEnd / 18, 0.22, 1.0)
        : clamp(distToEnd / 14, 0.35, 1.0);
      const env = startEnv * endEnv * nearEndScale;

      const offN = (wanderN + tremN + microN + textureN) * env;
      // Keep tangential jitter conservative in drag mode so sliders never overshoot past target
      const offT = isDrag ? 0 : (wanderT + tremT + microT) * env * 0.65;

      cur.x = clamp(cur.x + lnx * offN + tx * offT, 0, maxX);
      cur.y = clamp(cur.y + lny * offN + ty * offT, 0, maxY);
    }
  }

  // ==========================================================================
  // 3. Resample 500 Hz Physical Trace at 500 Hz USB Mouse HID Polling Cadence
  //    (with realistic 1-3ms HID jitter, optical CPI quantization & strict stride cap)
  // ==========================================================================
  // Honor explicit durationMs accurately, or scale smoothly toward desiredDurationMs
  const timeScale =
    typeof opts.durationMs === "number"
      ? (desiredDurationMs / 1000) / simTotalSec
      : clamp((desiredDurationMs / 1000) / simTotalSec, 0.72, 1.32);
  const finalDurationMs = clamp(Math.round(simTotalSec * timeScale * 1000), 45, 3200);

  const pollingHz = clamp(Number(opts.pollingHz) || 500, 60, 1000);
  const pollIntervalMs = 1000 / pollingHz; // 2.0ms at default 500 Hz USB HID polling!
  const minEmitDelayMs = pollingHz >= 300 ? 1 : pollingHz >= 180 ? 2 : 4;
  const autoSamples = clamp(Math.round(finalDurationMs / pollIntervalMs), 28, 900);
  const explicitSteps = typeof opts.steps === "number";
  const sampleCount = clamp(
    explicitSteps ? Math.round(opts.steps) : autoSamples,
    5,
    960
  );

  // Generate realistic uneven USB HID interrupt sample timestamps (mean = pollIntervalMs)
  const rawIntervals = [];
  let intervalSum = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const jitter = 0.72 + rand() * 0.56;
    rawIntervals.push(jitter);
    intervalSum += jitter;
  }

  function interpolateTraceAt(simT) {
    const clampedT = clamp(simT, 0, simTotalSec);
    let lo = 0;
    let hi = rawTrace.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (rawTrace[mid].t <= clampedT) lo = mid;
      else hi = mid;
    }
    const a = rawTrace[lo];
    const b = rawTrace[hi];
    const span = Math.max(1e-6, b.t - a.t);
    const alpha = clamp((clampedT - a.t) / span, 0, 1);
    return {
      x: clamp(Math.round(a.x + (b.x - a.x) * alpha), 0, maxX),
      y: clamp(Math.round(a.y + (b.y - a.y) * alpha), 0, maxY),
    };
  }

  const maxStepPx = explicitSteps
    ? Infinity
    : pollingHz >= 350
      ? isDrag
        ? 6
        : 9
      : isDrag
        ? 12
        : 18;
  const sampled = [];
  let elapsedMs = 0;
  let emittedMs = 0;
  let prevSimT = 0;
  let prevX = Math.round(startX);
  let prevY = Math.round(startY);

  const pushPoint = (x, y, rawDelayMs, isFinal, strideCap = Infinity) => {
    const gap = Math.hypot(x - prevX, y - prevY);
    if (Number.isFinite(strideCap) && gap > strideCap) {
      const extra = clamp(Math.ceil(gap / Math.max(2, strideCap - 1)), 2, 16);
      const sx = prevX;
      const sy = prevY;
      const stepDelay = Math.max(minEmitDelayMs, rawDelayMs / extra);
      for (let k = 1; k <= extra; k += 1) {
        const isLastSub = isFinal && k === extra;
        const t = k / extra;
        const ix = isLastSub ? x : clamp(Math.round(sx + (x - sx) * t), 0, maxX);
        const iy = isLastSub ? y : clamp(Math.round(sy + (y - sy) * t), 0, maxY);
        pushPoint(ix, iy, stepDelay, isLastSub, Infinity);
      }
      return;
    }
    const mx = x - prevX;
    const my = y - prevY;
    const delayMs = clamp(Math.round(rawDelayMs), minEmitDelayMs, 45);

    // Authentic optical mouse CPI quantization: zero-pixel-delta 500 Hz poll frames
    // fold cleanly into the next motion packet's inter-event dwell (capped at 48ms)
    if (mx === 0 && my === 0 && sampled.length > 0 && (!isFinal || (prevX === endX && prevY === endY))) {
      const prevSample = sampled[sampled.length - 1];
      const nextDelay = clamp(prevSample.delayMs + delayMs, minEmitDelayMs, 48);
      emittedMs += nextDelay - prevSample.delayMs;
      prevSample.delayMs = nextDelay;
      prevSample.tMs = emittedMs;
      return;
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
  };

  for (let i = 0; i < sampleCount; i += 1) {
    const dtMs = (rawIntervals[i] / intervalSum) * finalDurationMs;
    elapsedMs += dtMs;
    const isFinal = i === sampleCount - 1;
    const simT = isFinal ? simTotalSec : clamp((elapsedMs / finalDurationMs) * simTotalSec, 0, simTotalSec);
    const pt = isFinal ? { x: endX, y: endY } : interpolateTraceAt(simT);
    const stepDist = Math.hypot(pt.x - prevX, pt.y - prevY);
    const strideCap = i === 0 || isFinal ? Math.min(maxStepPx, 5) : maxStepPx;

    if (stepDist > strideCap && Number.isFinite(strideCap)) {
      // Subdivide fast peak or edge hop directly along the 500 Hz physical spline
      const subCount = clamp(Math.ceil(stepDist / Math.max(2, strideCap * 0.85)), 2, 16);
      const subDt = Math.max(minEmitDelayMs, dtMs / subCount);
      const segStartX = prevX;
      const segStartY = prevY;
      for (let s = 1; s <= subCount; s += 1) {
        const subIsFinal = isFinal && s === subCount;
        const frac = s / subCount;
        let subPt;
        if (subIsFinal) {
          subPt = { x: endX, y: endY };
        } else if (isFinal) {
          // Smooth minimum-jerk micro-landing onto final pixel
          const mj = minimumJerk(frac);
          subPt = {
            x: clamp(Math.round(segStartX + (endX - segStartX) * mj), 0, maxX),
            y: clamp(Math.round(segStartY + (endY - segStartY) * mj), 0, maxY),
          };
        } else {
          subPt = interpolateTraceAt(prevSimT + (simT - prevSimT) * frac);
        }
        pushPoint(subPt.x, subPt.y, subDt, subIsFinal, strideCap);
      }
    } else {
      pushPoint(pt.x, pt.y, dtMs, isFinal, strideCap);
    }
    prevSimT = simT;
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
  const defaultDuration = clamp(Math.round(230 + Math.pow(dist, 0.6) * 12.2), 200, 960);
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

/**
 * Split large scroll distances into 1-4 realistic human finger flicks separated by
 * natural finger-reset pauses and optional 1-3px unconscious hand micro-drift,
 * while preserving the exact integer delta sum.
 */
function buildHumanScrollFlicks({ deltaX = 0, deltaY = 0, smooth = true, seed } = {}) {
  const totalX = Math.round(Number(deltaX) || 0);
  const totalY = Math.round(Number(deltaY) || 0);
  if (totalX === 0 && totalY === 0) return [];
  if (!smooth) {
    return [
      {
        chunks: [{ deltaX: totalX, deltaY: totalY, delayMs: 0 }],
        pauseAfterMs: 0,
        driftX: 0,
        driftY: 0,
      },
    ];
  }
  const rand = createRng(seed);
  const magnitude = Math.max(Math.abs(totalX), Math.abs(totalY));
  if (magnitude <= 580) {
    return [
      {
        chunks: buildHumanScrollChunks({
          deltaX: totalX,
          deltaY: totalY,
          smooth: true,
          seed: typeof seed === "number" ? seed + 1 : undefined,
        }),
        pauseAfterMs: 0,
        driftX: 0,
        driftY: 0,
      },
    ];
  }
  const flickCount = clamp(Math.round(magnitude / 460), 2, 5);
  const weights = [];
  let weightSum = 0;
  for (let i = 0; i < flickCount; i += 1) {
    const w = 0.78 + rand() * 0.44;
    weights.push(w);
    weightSum += w;
  }
  const flicks = [];
  let accX = 0;
  let accY = 0;
  for (let i = 0; i < flickCount; i += 1) {
    const isLast = i === flickCount - 1;
    const fx = isLast ? totalX - accX : Math.round((totalX * weights[i]) / weightSum);
    const fy = isLast ? totalY - accY : Math.round((totalY * weights[i]) / weightSum);
    accX += fx;
    accY += fy;
    if (fx === 0 && fy === 0 && !isLast) continue;
    const subSeed = typeof seed === "number" ? seed + 31 * (i + 1) : undefined;
    flicks.push({
      chunks: buildHumanScrollChunks({ deltaX: fx, deltaY: fy, smooth: true, seed: subSeed }),
      pauseAfterMs: isLast
        ? 0
        : Math.round(sampleLognormal(rand, 145, 0.28, 75, 290)),
      driftX: isLast ? 0 : Math.round(clamp(sampleNormal(rand) * 1.4, -3, 3)),
      driftY: isLast ? 0 : Math.round(clamp(sampleNormal(rand) * 1.4, -3, 3)),
    });
  }
  return flicks;
}

/**
 * Sample realistic human key depression duration (ms) via lognormal distribution.
 */
function sampleHumanKeyHoldMs({ rapid = false, isSpecial = false, seed } = {}) {
  const rand = createRng(seed);
  if (rapid) {
    return Math.round(sampleLognormal(rand, 48, 0.28, 22, 108));
  }
  const median = isSpecial ? 74 : 62;
  return Math.round(sampleLognormal(rand, median, 0.27, 30, 145));
}

/**
 * Sample organic human cognitive/motor reaction micro-pauses between browser actions.
 */
function sampleHumanPauseMs(kind = "between_batch", seed) {
  const rand = createRng(seed);
  switch (kind) {
    case "after_scroll":
      return Math.round(sampleLognormal(rand, 128, 0.28, 65, 260));
    case "after_click_focus":
      return Math.round(sampleLognormal(rand, 118, 0.30, 55, 260));
    case "before_submit":
      return Math.round(sampleLognormal(rand, 148, 0.30, 70, 320));
    case "post_click":
      return Math.round(sampleLognormal(rand, 82, 0.28, 42, 175));
    case "pre_press":
      return Math.round(sampleLognormal(rand, 46, 0.30, 20, 115));
    case "between_batch":
    default:
      return Math.round(sampleLognormal(rand, 108, 0.30, 50, 240));
  }
}

/**
 * Generate realistic physiological 1-2px hand micro-tremor twitches while resting
 * on a target during pre-click visual fixation or hover dwell, strictly bounded
 * inside safe target interior bounds so clicks never miss.
 */
function buildHumanDwellTremor({
  x,
  y,
  durationMs = 80,
  rect = null,
  viewportWidth = 1280,
  viewportHeight = 800,
  seed,
} = {}) {
  const dur = clamp(Math.round(Number(durationMs) || 0), 0, 5000);
  if (dur < 36) return [];
  const rand = createRng(seed);
  const maxX = Math.max(1, Math.round(viewportWidth) - 1);
  const maxY = Math.max(1, Math.round(viewportHeight) - 1);
  const baseX = clamp(Math.round(Number(x) || 0), 1, maxX);
  const baseY = clamp(Math.round(Number(y) || 0), 1, maxY);

  let minSafeX = 1;
  let maxSafeX = maxX;
  let minSafeY = 1;
  let maxSafeY = maxY;
  if (Array.isArray(rect) && rect.length === 4) {
    const minDim = Math.min(Number(rect[2]) || 0, Number(rect[3]) || 0);
    if (minDim < 18) return []; // tiny icon: stay rock steady
    minSafeX = clamp(Math.round(rect[0]) + 3, 1, maxX);
    maxSafeX = clamp(Math.round(rect[0] + rect[2]) - 3, minSafeX, maxX);
    minSafeY = clamp(Math.round(rect[1]) + 3, 1, maxY);
    maxSafeY = clamp(Math.round(rect[1] + rect[3]) - 3, minSafeY, maxY);
  }

  // ~62% of short pre-click dwells and ~90% of longer hovers show 1-4 gentle 1px micro-tremors
  const prob = dur >= 180 ? 0.92 : 0.65;
  if (rand() > prob) return [];

  const maxEvents = clamp(Math.floor(dur / 45), 1, 6);
  const count = clamp(1 + Math.floor(rand() * maxEvents), 1, maxEvents);
  const events = [];
  let curX = baseX;
  let curY = baseY;
  let spentMs = 0;

  for (let i = 0; i < count; i += 1) {
    const remaining = dur - spentMs;
    if (remaining < 24) break;
    const waitMs = Math.round(
      clamp((remaining / (count - i + 1)) * (0.65 + rand() * 0.7), 16, Math.max(18, remaining - 8))
    );
    const dx = rand() < 0.72 ? (rand() < 0.5 ? -1 : 1) : 0;
    const dy = dx === 0 || rand() < 0.55 ? (rand() < 0.5 ? -1 : 1) : 0;
    // Gently pull back toward baseX/baseY if already 2px away
    const candX = clamp(
      Math.abs(curX + dx - baseX) <= 2 ? curX + dx : baseX + Math.sign(baseX - curX),
      minSafeX,
      maxSafeX
    );
    const candY = clamp(
      Math.abs(curY + dy - baseY) <= 2 ? curY + dy : baseY + Math.sign(baseY - curY),
      minSafeY,
      maxSafeY
    );
    if (candX === curX && candY === curY) continue;
    spentMs += waitMs;
    events.push({
      x: candX,
      y: candY,
      delayMs: waitMs,
      movementX: candX - curX,
      movementY: candY - curY,
    });
    curX = candX;
    curY = candY;
  }
  return events;
}

/**
 * Generate an organic post-click wrist-relaxation micro-drift (2-7px over 38-95ms
 * at 500 Hz polling cadence). Real humans relax their index finger & wrist grip right
 * after button release on ~38% of standalone clicks, producing a soft 1px-per-step
 * continuation/down-right drift instead of freezing dead at the click pixel.
 */
function buildPostClickRelaxDrift({
  x,
  y,
  prevAngle,
  viewportWidth = 1280,
  viewportHeight = 800,
  persona = null,
  pollingHz = 500,
  force = false,
  seed,
} = {}) {
  const rand = createRng(seed);
  if (!force && rand() > 0.38) return [];

  const maxX = Math.max(4, Math.round(viewportWidth) - 1);
  const maxY = Math.max(4, Math.round(viewportHeight) - 1);
  const startX = clamp(Math.round(Number(x) || 0), 2, maxX - 2);
  const startY = clamp(Math.round(Number(y) || 0), 2, maxY - 2);

  const handedness = persona?.handedness === "left" ? "left" : "right";
  // Natural wrist-relaxation vector: slightly downward-right for right-hand, downward-left for left-hand
  let dirX = handedness === "left" ? -0.55 : 0.55;
  let dirY = 0.83;
  if (typeof prevAngle === "number" && Number.isFinite(prevAngle)) {
    dirX = dirX * 0.65 + Math.cos(prevAngle) * 0.35;
    dirY = dirY * 0.65 + Math.sin(prevAngle) * 0.35;
  }
  const baseAngle = Math.atan2(dirY, dirX) + sampleNormal(rand) * 0.52;
  const driftDist = clamp(2.2 + rand() * 4.6, 2.0, 6.8);
  const endX = clamp(Math.round(startX + Math.cos(baseAngle) * driftDist), 2, maxX - 2);
  const endY = clamp(Math.round(startY + Math.sin(baseAngle) * driftDist), 2, maxY - 2);
  if (Math.hypot(endX - startX, endY - startY) < 1.5) return [];

  const hz = clamp(Number(pollingHz) || 500, 60, 1000);
  const pollMs = 1000 / hz;
  const minDelayMs = hz >= 300 ? 1 : hz >= 180 ? 2 : 4;
  const durationMs = Math.round(sampleLognormal(rand, 62, 0.24, 38, 95));
  const totalFrames = clamp(Math.round(durationMs / pollMs), 10, 60);

  const points = [];
  let prevX = startX;
  let prevY = startY;
  let emittedMs = 0;
  let pendingDelay = 0;
  // Gentle initial post-release latency (10-22ms) before finger relaxes off the button
  const initialLeadMs = Math.round(10 + rand() * 12);

  for (let i = 1; i <= totalFrames; i += 1) {
    const frac = i / totalFrames;
    const ease = minimumJerk(frac);
    const stepDelay = Math.max(minDelayMs, Math.round(pollMs * (0.75 + rand() * 0.5)));
    pendingDelay += i === 1 ? initialLeadMs : stepDelay;

    const targetFx = startX + (endX - startX) * ease;
    const targetFy = startY + (endY - startY) * ease;
    let nx = i === totalFrames ? endX : clamp(Math.round(targetFx), 2, maxX - 2);
    let ny = i === totalFrames ? endY : clamp(Math.round(targetFy), 2, maxY - 2);

    // Keep each relax-drift tick to at most 1px per axis so it glides imperceptibly smoothly
    const dx = clamp(nx - prevX, -1, 1);
    const dy = clamp(ny - prevY, -1, 1);
    nx = prevX + dx;
    ny = prevY + dy;

    if (dx === 0 && dy === 0) continue;
    const delayMs = clamp(pendingDelay, minDelayMs, 42);
    pendingDelay = 0;
    emittedMs += delayMs;
    points.push({
      x: nx,
      y: ny,
      delayMs,
      movementX: dx,
      movementY: dy,
      tMs: emittedMs,
    });
    prevX = nx;
    prevY = ny;
  }

  // Finish any remaining 1px step cleanly if rounding stopped 1px short of endX/endY
  while (prevX !== endX || prevY !== endY) {
    const dx = Math.sign(endX - prevX);
    const dy = Math.sign(endY - prevY);
    const delayMs = clamp(Math.round(pollMs * (2.5 + rand() * 2.5)), minDelayMs, 24);
    emittedMs += delayMs;
    prevX += dx;
    prevY += dy;
    points.push({
      x: prevX,
      y: prevY,
      delayMs,
      movementX: dx,
      movementY: dy,
      tMs: emittedMs,
    });
  }

  return points;
}

module.exports = {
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
  sampleLognormal,
  clamp,
  minimumJerk,
  humanVelocityProgress,
};
