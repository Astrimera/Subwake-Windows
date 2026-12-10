import React, { useEffect, useRef } from "react";
import {
  hexToRgb01,
  hexToRgb255,
  toPrismAccentStop,
  type PrismEffectStyle,
  type PrismTone,
  type PrismToneConfig,
} from "../lib/prismSettings";

export type { PrismEffectStyle, PrismTone, PrismToneConfig };

interface PrismAtmosphereProps {
  tone: PrismTone;
  effectStyle: PrismEffectStyle;
  config: PrismToneConfig;
}

interface TrailImpulse {
  x: number;
  y: number;
  vx: number;
  vy: number;
  energy: number;
}

interface ClickRipple {
  x: number;
  y: number;
  age: number;
  duration: number;
}

const TRAIL_COUNT = 16;
const MAX_RIPPLES = 4;
const MAX_FLOW_SPEED_SCALE = 0.2;
const MAX_MOUSE_STRENGTH_SCALE = 0.2;

const PRISM_SURFACE_SELECTOR = [
  ".cy-chat-bubbles .cy-msg-assistant-bubble",
  ".cy-composer-shell",
  ".cy-sb-global-card",
  ".cy-sb-project-card",
  ".cy-sb-models-card",
  ".cy-task-card",
  ".cy-agent-card",
  ".cy-page-card",
  ".cy-plugin-card",
  ".cy-cu-session-card",
  ".cy-work-card",
  ".cy-work-editor",
  ".cy-chat-work-proposal",
  ".cy-mp-kpi-card",
  ".cy-mp-thread-row",
  ".cy-mp-panel",
  ".cy-card",
  ".cy-theme-card",
  ".cy-boot-card",
].join(", ");

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_light;
uniform float u_glowMode;
uniform float u_mouseStrength;
uniform vec3 u_c0;
uniform vec3 u_c1;
uniform vec3 u_c2;
uniform vec3 u_c3;
uniform vec2 u_mouse;
uniform vec2 u_mouseVel;
uniform float u_cursorAlpha;
uniform vec4 u_trail[${TRAIL_COUNT}];
uniform float u_trailEnergy[${TRAIL_COUNT}];
uniform vec4 u_ripples[${MAX_RIPPLES}];

// Compact 2D Simplex Noise (Ashima / Gustavson)
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec3 permute(vec3 x) { return mod289(((x * 34.0) + 1.0) * x); }

float snoise(vec2 v) {
  const vec4 C = vec4(
    0.211324865405187,
    0.366025403784439,
    -0.577350269189626,
    0.024390243902439
  );
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod289(i);
  vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

// 3-octave smooth liquid FBM with gentle octave rotation
float fbm(vec2 p) {
  float value = 0.0;
  float amp = 0.54;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    value += amp * (snoise(p) * 0.5 + 0.5);
    p = rot * p * 1.92 + vec2(3.7, 1.9);
    amp *= 0.5;
  }
  return value;
}

vec3 computeFluid(vec2 uv, vec2 p, float aspect, float mStr, float lightAmt) {
  vec2 flowP = p;
  float mouseEnergy = 0.0;
  float wakeGlow = 0.0;
  float rippleSheen = 0.0;

  if (mStr > 0.001) {
    // 1. Multi-node interactive mouse fluid advection & tight localized curl wake
    for (int i = 0; i < ${TRAIL_COUNT}; i++) {
      float e = u_trailEnergy[i];
      if (e > 0.002) {
        vec2 tp = (u_trail[i].xy - 0.5) * vec2(aspect, 1.0);
        vec2 d = flowP - tp;
        float dist2 = dot(d, d);
        float w = exp(-dist2 * 84.0) * e * mStr;
        vec2 vel = u_trail[i].zw;
        float speed = length(vel);
        vec2 perp = vec2(-d.y, d.x);
        flowP -= vel * w * 0.48;
        flowP += perp * (w * (0.24 + speed * 0.85));
        mouseEnergy += w * (0.34 + speed * 1.15);
        wakeGlow += exp(-dist2 * 155.0) * e * mStr * (0.20 + speed * 0.72);
      }
    }

    // 2. Live damped cursor magnetic fluid lensing & subtle localized twist
    vec2 mp = (u_mouse - 0.5) * vec2(aspect, 1.0);
    vec2 dm = flowP - mp;
    float dm2 = dot(dm, dm);
    float cursorField = exp(-dm2 * 48.0) * u_cursorAlpha * mStr;
    float cursorCore = exp(-dm2 * 120.0) * u_cursorAlpha * mStr;
    float swirlAngle = cursorField * (0.52 + length(u_mouseVel) * 0.62);
    float ca = cos(swirlAngle);
    float sa = sin(swirlAngle);
    flowP = mp + mat2(ca, -sa, sa, ca) * (flowP - mp) * (1.0 - cursorField * 0.10);
    mouseEnergy += cursorField * 0.58;
    wakeGlow += cursorCore * 0.55;

    // 3. Compact refractive fluid wavefront ripples on click
    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
      vec4 rip = u_ripples[i];
      if (rip.w > 0.5) {
        vec2 rp = (rip.xy - 0.5) * vec2(aspect, 1.0);
        vec2 dr = flowP - rp;
        float dist = length(dr) + 0.0001;
        float age = clamp(rip.z, 0.0, 1.0);
        float life = max(1.0 - age, 0.0001);
        float radius = 0.01 + (1.0 - pow(life, 2.35)) * 0.28;
        float band = dist - radius;
        float env = exp(-band * band * 480.0) * pow(life, 1.4) * mStr;
        float echoBand = dist - radius * 0.76;
        float echoEnv = exp(-echoBand * echoBand * 620.0) * pow(life, 1.8) * 0.45 * mStr;
        flowP += (dr / dist) * (sin(band * 34.0) * env * 0.075 + sin(echoBand * 28.0) * echoEnv * 0.036);
        rippleSheen += env * 0.92 + echoEnv * 0.48;
      }
    }
  }

  // 4. Two-stage domain-warped liquid silk FBM
  float t = u_time * 0.28;
  vec2 drift = vec2(sin(t * 0.55) * 0.28, cos(t * 0.42) * 0.22);
  vec2 q = vec2(
    fbm(flowP * 1.12 + drift + vec2(t * 0.68, -t * 0.44)),
    fbm(flowP * 1.12 - drift + vec2(-t * 0.48 + 4.2, t * 0.62 + 1.8))
  );
  vec2 r = vec2(
    fbm(flowP * 1.55 + 1.95 * q + vec2(t * 0.52 + 1.7, t * 0.38 + 8.6)),
    fbm(flowP * 1.55 + 1.95 * q + vec2(-t * 0.44 + 7.9, -t * 0.54 + 2.5))
  );
  float f = fbm(flowP * 1.28 + 1.75 * r + vec2(t * 0.26, -t * 0.21));

  float foldA = pow(clamp(1.0 - abs(f * 2.0 - 1.0), 0.0001, 1.0), 2.4);
  float foldB = smoothstep(0.32, 0.86, dot(r, vec2(0.68, 0.73)));
  float chromaPhase = clamp(q.x * 0.55 + r.y * 0.45 + sin(t * 0.45 + uv.x * 2.2) * 0.12, 0.0, 1.0);

  // Dark fluid
  vec3 dBase    = mix(vec3(0.032, 0.025, 0.068), u_c2 * 0.16, 0.42);
  vec3 dIndigo  = mix(dBase, mix(u_c1, u_c2, 0.58), 0.35);
  vec3 dIridescent = mix(u_c0, u_c1, smoothstep(0.08, 0.42, chromaPhase));
  dIridescent = mix(dIridescent, u_c2, smoothstep(0.35, 0.72, q.y * 0.65 + f * 0.35));
  dIridescent = mix(dIridescent, u_c3, smoothstep(0.54, 0.92, r.x * 0.62 + uv.x * 0.25 + 0.08));

  vec3 darkCol = mix(dBase, dIndigo, smoothstep(0.18, 0.76, f));
  darkCol = mix(darkCol, dIridescent, smoothstep(0.28, 0.85, foldB) * 0.42);
  darkCol += dIridescent * foldA * (0.19 + 0.10 * sin(t + r.x * 4.5));
  float darkCenterQuiet = 1.0 - 0.22 * exp(-dot(p * vec2(0.9, 1.15), p * vec2(0.9, 1.15)) * 2.4);
  darkCol *= darkCenterQuiet;

  vec3 dWakeTint = mix(u_c0, u_c3, 0.5 + 0.5 * sin(u_time * 0.7 + uv.x * 3.2 + uv.y * 2.1));
  darkCol += mix(u_c1, dWakeTint, 0.55) * (clamp(mouseEnergy, 0.0, 1.5) * 0.12 + clamp(wakeGlow, 0.0, 1.3) * 0.22);
  darkCol += mix(u_c0, u_c3, smoothstep(0.2, 0.8, r.y)) * clamp(rippleSheen, 0.0, 1.5) * 0.30;

  // Light fluid
  vec3 lBase  = mix(vec3(0.980, 0.976, 0.996), mix(u_c0, u_c2, 0.5), 0.045);
  vec3 lC0    = mix(u_c0, vec3(1.0), 0.14);
  vec3 lC1    = mix(u_c1, vec3(1.0), 0.14);
  vec3 lC2    = mix(u_c2, vec3(1.0), 0.14);
  vec3 lC3    = mix(u_c3, vec3(1.0), 0.14);
  vec3 lGold  = vec3(1.000, 0.910, 0.745);

  vec3 lIridescent = mix(lC0, lC1, smoothstep(0.08, 0.44, chromaPhase));
  lIridescent = mix(lIridescent, lC2, smoothstep(0.32, 0.72, q.y * 0.62 + f * 0.38));
  lIridescent = mix(lIridescent, lC3, smoothstep(0.52, 0.90, r.x * 0.60 + uv.x * 0.28 + 0.06));
  lIridescent = mix(lIridescent, lGold, smoothstep(0.72, 0.97, q.x * r.x) * 0.26);

  float lightWash = smoothstep(0.16, 0.86, foldB * 0.68 + f * 0.32);
  vec3 lightCol = mix(lBase, lIridescent, lightWash * 0.48);
  lightCol = mix(lightCol, mix(lIridescent, vec3(1.0), 0.22), foldA * 0.30);
  float lightCenterAir = 0.20 * exp(-dot(p * vec2(0.85, 1.15), p * vec2(0.85, 1.15)) * 2.2);
  lightCol = mix(lightCol, lBase, lightCenterAir);

  vec3 lWakeTint = mix(u_c0, u_c3, 0.5 + 0.5 * sin(u_time * 0.75 + uv.x * 3.0));
  vec3 lWakeMix = mix(u_c2, lWakeTint, 0.58);
  lightCol = mix(lightCol, lWakeMix, clamp(mouseEnergy * 0.13 + wakeGlow * 0.19, 0.0, 0.38));
  lightCol = mix(lightCol, vec3(1.0, 0.99, 1.0), clamp(wakeGlow * 0.16, 0.0, 0.20));
  lightCol = mix(lightCol, mix(lC2, lC3, r.y), clamp(rippleSheen * 0.30, 0.0, 0.42));

  return mix(darkCol, lightCol, lightAmt);
}

vec3 computePureGlow(vec2 uv, vec2 p, float aspect, float mStr, float lightAmt) {
  // Pure dynamic ambient light: clean studio canvas + perimeter breathing light pools
  // + delicate caustic sweep + crisp cursor spotlight & click light rings (zero liquid noise)
  float t = u_time * 0.42;

  vec2 orb0 = vec2(-0.46 * aspect + sin(t * 0.62) * 0.16,  0.34 + cos(t * 0.51) * 0.12);
  vec2 orb1 = vec2( 0.44 * aspect + cos(t * 0.54) * 0.16,  0.32 + sin(t * 0.64) * 0.12);
  vec2 orb2 = vec2(-0.34 * aspect + cos(t * 0.47 + 1.5) * 0.18, -0.36 + sin(t * 0.53) * 0.11);
  vec2 orb3 = vec2( 0.42 * aspect + sin(t * 0.58 + 2.1) * 0.16, -0.34 + cos(t * 0.46) * 0.12);

  float g0 = exp(-dot(p - orb0, p - orb0) * 1.95);
  float g1 = exp(-dot(p - orb1, p - orb1) * 1.85);
  float g2 = exp(-dot(p - orb2, p - orb2) * 1.80);
  float g3 = exp(-dot(p - orb3, p - orb3) * 1.90);

  // Soft diagonal aurora light veil drifting across the upper edge
  float beamPos = (uv.x * 0.72 + uv.y * 0.58) - (0.68 + sin(t * 0.48) * 0.18);
  float beam = exp(-beamPos * beamPos * 14.0) * smoothstep(0.10, 0.95, uv.y) * 0.36;
  vec3 beamCol = mix(u_c0, mix(u_c1, u_c3, 0.5 + 0.5 * sin(t * 0.6 + uv.x * 2.4)), 0.55);

  // Subtle top ambient edge luminance
  float topEdgeGlow = exp(-pow(1.0 - uv.y, 2.0) * 16.0) * 0.22;
  vec3 edgeTint = mix(u_c1, u_c2, 0.5 + 0.5 * sin(uv.x * 3.14 + t * 0.7));

  // Compact mouse spotlight halo & pure click light rings (no fluid warp)
  float spotSoft = 0.0;
  float spotCore = 0.0;
  float ringLight = 0.0;
  if (mStr > 0.001) {
    vec2 mp = (u_mouse - 0.5) * vec2(aspect, 1.0);
    vec2 dm = p - mp;
    float dm2 = dot(dm, dm);
    spotSoft = exp(-dm2 * 36.0) * u_cursorAlpha * mStr;
    spotCore = exp(-dm2 * 115.0) * u_cursorAlpha * mStr;

    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
      vec4 rip = u_ripples[i];
      if (rip.w > 0.5) {
        vec2 rp = (rip.xy - 0.5) * vec2(aspect, 1.0);
        float dist = length(p - rp);
        float age = clamp(rip.z, 0.0, 1.0);
        float life = max(1.0 - age, 0.0001);
        float radius = 0.01 + (1.0 - pow(life, 2.2)) * 0.24;
        float band = dist - radius;
        ringLight += exp(-band * band * 680.0) * pow(life, 1.45) * mStr;
      }
    }
  }

  vec3 cursorTint = mix(u_c0, u_c3, 0.5 + 0.5 * sin(t * 0.8 + uv.x * 2.8));

  // Dark Pure Dynamic Light
  vec3 dBase = mix(vec3(0.036, 0.031, 0.068), u_c2 * 0.10, 0.30);
  vec3 darkCol = dBase;
  darkCol += u_c0 * g0 * 0.24 + u_c1 * g1 * 0.23 + u_c2 * g2 * 0.25 + u_c3 * g3 * 0.22;
  darkCol += beamCol * beam * 0.44 + edgeTint * topEdgeGlow * 0.55;
  float darkCenterClean = 1.0 - 0.24 * exp(-dot(p * vec2(0.85, 1.1), p * vec2(0.85, 1.1)) * 2.6);
  darkCol *= darkCenterClean;
  darkCol += mix(u_c1, cursorTint, 0.55) * (spotSoft * 0.20 + spotCore * 0.26);
  darkCol += mix(u_c0, u_c2, 0.5) * clamp(ringLight, 0.0, 1.4) * 0.34;

  // Light Pure Dynamic Light
  vec3 lBase = mix(vec3(0.986, 0.984, 0.998), mix(u_c0, u_c2, 0.5), 0.028);
  vec3 lC0 = mix(u_c0, vec3(1.0), 0.16);
  vec3 lC1 = mix(u_c1, vec3(1.0), 0.16);
  vec3 lC2 = mix(u_c2, vec3(1.0), 0.16);
  vec3 lC3 = mix(u_c3, vec3(1.0), 0.16);

  vec3 lightCol = lBase;
  lightCol = mix(lightCol, lC0, clamp(g0 * 0.24, 0.0, 0.30));
  lightCol = mix(lightCol, lC1, clamp(g1 * 0.22, 0.0, 0.28));
  lightCol = mix(lightCol, lC2, clamp(g2 * 0.24, 0.0, 0.30));
  lightCol = mix(lightCol, lC3, clamp(g3 * 0.22, 0.0, 0.28));
  lightCol = mix(lightCol, mix(beamCol, vec3(1.0), 0.22), clamp(beam * 0.30, 0.0, 0.22));
  lightCol = mix(lightCol, mix(edgeTint, vec3(1.0), 0.25), clamp(topEdgeGlow * 0.32, 0.0, 0.18));
  float lightCenterClean = 0.28 * exp(-dot(p * vec2(0.85, 1.1), p * vec2(0.85, 1.1)) * 2.4);
  lightCol = mix(lightCol, lBase, lightCenterClean);
  lightCol = mix(lightCol, mix(u_c2, cursorTint, 0.5), clamp(spotSoft * 0.18 + spotCore * 0.22, 0.0, 0.34));
  lightCol = mix(lightCol, mix(lC2, lC3, 0.5), clamp(ringLight * 0.34, 0.0, 0.42));

  return mix(darkCol, lightCol, lightAmt);
}

void main() {
  vec2 uv = gl_FragCoord.xy / max(u_resolution, vec2(1.0));
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
  float mStr = clamp(u_mouseStrength, 0.0, 1.0);
  float lightAmt = clamp(u_light, 0.0, 1.0);
  float glowAmt = clamp(u_glowMode, 0.0, 1.0);

  vec3 col;
  if (glowAmt <= 0.001) {
    col = computeFluid(uv, p, aspect, mStr, lightAmt);
  } else if (glowAmt >= 0.999) {
    col = computePureGlow(uv, p, aspect, mStr, lightAmt);
  } else {
    col = mix(
      computeFluid(uv, p, aspect, mStr, lightAmt),
      computePureGlow(uv, p, aspect, mStr, lightAmt),
      glowAmt
    );
  }

  // Subtle screen-space dither to prevent 8-bit gradient banding
  float dither = (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  col = clamp(col + dither, 0.0, 1.0);

  gl_FragColor = vec4(col, 1.0);
}
`;

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createShaderProgram(gl: WebGLRenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function applyPrismCssPalette(
  rootEl: HTMLElement,
  config: PrismToneConfig,
  effectStyle: PrismEffectStyle
) {
  rootEl.dataset.prismEffect = effectStyle;
  for (let i = 0; i < 4; i++) {
    const hex = config.colors[i];
    const [r, g, b] = hexToRgb255(hex);
    rootEl.style.setProperty(`--prism-c${i}`, hex);
    rootEl.style.setProperty(`--prism-c${i}-rgb`, `${r}, ${g}, ${b}`);
    rootEl.style.setProperty(`--prism-accent-${i}`, toPrismAccentStop(hex));
  }
  const speedNorm = Math.max(0, Math.min(1, config.flowSpeed / 100));
  if (speedNorm <= 0.001) {
    rootEl.style.setProperty("--prism-flow-play", "paused");
    rootEl.style.setProperty("--prism-flow-dur", "240s");
    rootEl.style.setProperty("--prism-flow-dur-fast", "180s");
  } else {
    // 20% of previous speed = 5x longer animation cycle durations
    const baseDur = Math.max(28, Math.min(240, 45 / Math.max(0.18, speedNorm)));
    const fastDur = Math.max(20, Math.min(180, 32.5 / Math.max(0.18, speedNorm)));
    rootEl.style.setProperty("--prism-flow-play", "running");
    rootEl.style.setProperty("--prism-flow-dur", `${baseDur.toFixed(1)}s`);
    rootEl.style.setProperty("--prism-flow-dur-fast", `${fastDur.toFixed(1)}s`);
  }
  const mouseNorm = Math.max(0, Math.min(1, config.mouseStrength / 100));
  rootEl.style.setProperty(
    "--prism-card-lit-opacity",
    (mouseNorm * 0.85 * MAX_MOUSE_STRENGTH_SCALE).toFixed(3)
  );
}

/**
 * Unified Prism Atmosphere renderer supporting both:
 *  - "fluid": GPU two-stage domain-warped liquid silk with mouse advection & ripples
 *  - "glow":  Pure dynamic ambient light pools, caustic veil, cursor spotlight & light rings
 * across both dark and light appearances with smooth cross-fades and Canvas2D fallback.
 */
export const PrismAtmosphere: React.FC<PrismAtmosphereProps> = ({
  tone,
  effectStyle,
  config,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toneRef = useRef<PrismTone>(tone);
  const effectStyleRef = useRef<PrismEffectStyle>(effectStyle);
  const configRef = useRef<PrismToneConfig>(config);
  const renderStaticRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    toneRef.current = tone;
    effectStyleRef.current = effectStyle;
    configRef.current = config;
    applyPrismCssPalette(document.documentElement, config, effectStyle);
    renderStaticRef.current?.();
  }, [tone, effectStyle, config]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const rootEl = document.documentElement;
    let width = Math.max(1, window.innerWidth || canvas.clientWidth || 1280);
    let height = Math.max(1, window.innerHeight || canvas.clientHeight || 800);

    let gl: WebGLRenderingContext | null = null;
    let program: WebGLProgram | null = null;
    let vertexBuffer: WebGLBuffer | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;

    interface GlLocations {
      pos: number;
      resolution: WebGLUniformLocation | null;
      time: WebGLUniformLocation | null;
      light: WebGLUniformLocation | null;
      glowMode: WebGLUniformLocation | null;
      mouseStrength: WebGLUniformLocation | null;
      c0: WebGLUniformLocation | null;
      c1: WebGLUniformLocation | null;
      c2: WebGLUniformLocation | null;
      c3: WebGLUniformLocation | null;
      mouse: WebGLUniformLocation | null;
      mouseVel: WebGLUniformLocation | null;
      cursorAlpha: WebGLUniformLocation | null;
      trail: WebGLUniformLocation | null;
      trailEnergy: WebGLUniformLocation | null;
      ripples: WebGLUniformLocation | null;
    }

    let loc: GlLocations | null = null;

    const initWebGL = (): boolean => {
      try {
        const context = canvas.getContext("webgl", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
          powerPreference: "default",
        });
        if (!context) return false;
        const prog = createShaderProgram(context);
        if (!prog) return false;

        const buf = context.createBuffer();
        if (!buf) {
          context.deleteProgram(prog);
          return false;
        }
        context.bindBuffer(context.ARRAY_BUFFER, buf);
        context.bufferData(
          context.ARRAY_BUFFER,
          new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
          context.STATIC_DRAW
        );

        const posLoc = context.getAttribLocation(prog, "a_pos");
        context.enableVertexAttribArray(posLoc);
        context.vertexAttribPointer(posLoc, 2, context.FLOAT, false, 0, 0);

        gl = context;
        program = prog;
        vertexBuffer = buf;
        loc = {
          pos: posLoc,
          resolution: context.getUniformLocation(prog, "u_resolution"),
          time: context.getUniformLocation(prog, "u_time"),
          light: context.getUniformLocation(prog, "u_light"),
          glowMode: context.getUniformLocation(prog, "u_glowMode"),
          mouseStrength: context.getUniformLocation(prog, "u_mouseStrength"),
          c0: context.getUniformLocation(prog, "u_c0"),
          c1: context.getUniformLocation(prog, "u_c1"),
          c2: context.getUniformLocation(prog, "u_c2"),
          c3: context.getUniformLocation(prog, "u_c3"),
          mouse: context.getUniformLocation(prog, "u_mouse"),
          mouseVel: context.getUniformLocation(prog, "u_mouseVel"),
          cursorAlpha: context.getUniformLocation(prog, "u_cursorAlpha"),
          trail: context.getUniformLocation(prog, "u_trail[0]"),
          trailEnergy: context.getUniformLocation(prog, "u_trailEnergy[0]"),
          ripples: context.getUniformLocation(prog, "u_ripples[0]"),
        };
        return true;
      } catch {
        return false;
      }
    };

    const usingWebGL = initWebGL();
    canvas.dataset.renderer = usingWebGL ? "webgl" : "canvas2d";
    if (!usingWebGL) {
      ctx2d = canvas.getContext("2d", { alpha: false });
      if (!ctx2d) return;
    }

    const trail: TrailImpulse[] = Array.from({ length: TRAIL_COUNT }, () => ({
      x: 0.5,
      y: 0.5,
      vx: 0,
      vy: 0,
      energy: 0,
    }));
    let trailCursor = 0;
    const trailVecBuf = new Float32Array(TRAIL_COUNT * 4);
    const trailEnergyBuf = new Float32Array(TRAIL_COUNT);
    const rippleBuf = new Float32Array(MAX_RIPPLES * 4);
    const ripples: ClickRipple[] = [];

    let targetX = width * 0.5;
    let targetY = height * 0.45;
    // Two-pole critically-damped smooth cursor position (target -> smoothMid -> cursor)
    let smoothMidX = targetX;
    let smoothMidY = targetY;
    let cursorX = targetX;
    let cursorY = targetY;
    let prevCursorX = cursorX;
    let prevCursorY = cursorY;
    let smoothVx = 0;
    let smoothVy = 0;
    let lastEmitX = cursorX;
    let lastEmitY = cursorY;
    let pointerInside = false;
    let cursorAlpha = 0;
    let lightBlend = toneRef.current === "light" ? 1 : 0;
    let glowBlend = effectStyleRef.current === "glow" ? 1 : 0;
    let currentMouseStrength =
      Math.max(0, Math.min(1, configRef.current.mouseStrength / 100)) * MAX_MOUSE_STRENGTH_SCALE;

    const initialColors = configRef.current.colors.map(hexToRgb01);
    const curColors = new Float32Array([
      ...initialColors[0],
      ...initialColors[1],
      ...initialColors[2],
      ...initialColors[3],
    ]);

    let lastVarX = -1;
    let lastVarY = -1;
    let lastVarAlpha = -1;
    let lastVarTilt = -999;

    let litSurface: HTMLElement | null = null;
    let litSurfaceRect: DOMRect | null = null;
    let litRectUpdatedAt = 0;
    let lastLitX = Number.NaN;
    let lastLitY = Number.NaN;

    let rafId = 0;
    let lastTs = performance.now();
    let flowTime = 0;
    let running = false;

    const reducedMotionMql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reducedMotion = Boolean(reducedMotionMql?.matches);

    const resize = () => {
      litSurfaceRect = null;
      width = Math.max(1, window.innerWidth || canvas.clientWidth || 1280);
      height = Math.max(1, window.innerHeight || canvas.clientHeight || 800);
      if (gl) {
        const renderScale = Math.min(0.68, 860 / Math.max(1, width));
        const bw = Math.max(240, Math.round(width * renderScale));
        const bh = Math.max(160, Math.round(height * renderScale));
        canvas.width = bw;
        canvas.height = bh;
        gl.viewport(0, 0, bw, bh);
      } else if (ctx2d) {
        const dpr = Math.min(window.devicePixelRatio || 1, 1.0);
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      if (reducedMotion) {
        drawFrame(0);
      }
    };

    const clearLitSurface = () => {
      if (litSurface) {
        litSurface.removeAttribute("data-prism-lit");
        litSurface.style.removeProperty("--prism-lx");
        litSurface.style.removeProperty("--prism-ly");
        litSurface = null;
      }
      litSurfaceRect = null;
      litRectUpdatedAt = 0;
      lastLitX = Number.NaN;
      lastLitY = Number.NaN;
    };

    const syncSurfaceHighlight = (nowMs: number) => {
      if (
        !pointerInside ||
        !litSurface ||
        !litSurface.isConnected ||
        currentMouseStrength <= 0.0005
      ) {
        if (litSurface && (!litSurface.isConnected || currentMouseStrength <= 0.0005)) {
          clearLitSurface();
        }
        return;
      }
      if (!litSurfaceRect || nowMs - litRectUpdatedAt > 140) {
        litSurfaceRect = litSurface.getBoundingClientRect();
        litRectUpdatedAt = nowMs;
      }
      const lx = cursorX - litSurfaceRect.left;
      const ly = cursorY - litSurfaceRect.top;
      if (
        !Number.isNaN(lastLitX) &&
        Math.abs(lx - lastLitX) < 0.08 &&
        Math.abs(ly - lastLitY) < 0.08
      ) {
        return;
      }
      lastLitX = lx;
      lastLitY = ly;
      litSurface.style.setProperty("--prism-lx", `${lx.toFixed(2)}px`);
      litSurface.style.setProperty("--prism-ly", `${ly.toFixed(2)}px`);
    };

    const syncRootCssVars = () => {
      const effectiveAlpha = cursorAlpha * currentMouseStrength;
      const nx = Math.max(0, Math.min(1, cursorX / Math.max(1, width)));
      const ny = Math.max(0, Math.min(1, cursorY / Math.max(1, height)));
      const tilt = 126 + (nx - 0.5) * 42 * currentMouseStrength;

      const dx = Math.abs(cursorX - lastVarX);
      const dy = Math.abs(cursorY - lastVarY);
      const da = Math.abs(effectiveAlpha - lastVarAlpha);
      const dtilt = Math.abs(tilt - lastVarTilt);
      if (dx < 0.08 && dy < 0.08 && da < 0.001 && dtilt < 0.05) return;

      lastVarX = cursorX;
      lastVarY = cursorY;
      lastVarAlpha = effectiveAlpha;
      lastVarTilt = tilt;

      rootEl.style.setProperty("--prism-mx", `${cursorX.toFixed(2)}px`);
      rootEl.style.setProperty("--prism-my", `${cursorY.toFixed(2)}px`);
      rootEl.style.setProperty("--prism-mx-pct", `${(nx * 100).toFixed(2)}%`);
      rootEl.style.setProperty("--prism-my-pct", `${(ny * 100).toFixed(2)}%`);
      rootEl.style.setProperty("--prism-cursor-alpha", effectiveAlpha.toFixed(4));
      rootEl.style.setProperty("--prism-tilt-angle", `${tilt.toFixed(2)}deg`);
    };

    const drawCanvas2DFallback = (t: number) => {
      if (!ctx2d) return;
      const isLight = lightBlend >= 0.5;
      const isGlow = glowBlend >= 0.5;
      const w = width;
      const h = height;
      const diag = Math.max(w, h);
      const nx = cursorX / Math.max(1, w);
      const ny = cursorY / Math.max(1, h);
      const mStr = currentMouseStrength;

      const rgb = [0, 1, 2, 3].map((idx) => [
        Math.round(curColors[idx * 3] * 255),
        Math.round(curColors[idx * 3 + 1] * 255),
        Math.round(curColors[idx * 3 + 2] * 255),
      ]);
      const rgba = (idx: number, a: number) =>
        `rgba(${rgb[idx][0]}, ${rgb[idx][1]}, ${rgb[idx][2]}, ${a.toFixed(3)})`;

      ctx2d.globalCompositeOperation = "source-over";
      ctx2d.globalAlpha = 1;
      ctx2d.fillStyle = isLight ? "#faf9ff" : "#090716";
      ctx2d.fillRect(0, 0, w, h);

      const alphaMain = isGlow ? (isLight ? 0.18 : 0.17) : isLight ? 0.28 : 0.24;
      const alphaMid = isGlow ? 0.05 : isLight ? 0.1 : 0.08;
      const clouds: Array<[number, number, number, string, string]> = isGlow
        ? [
            [0.08 + Math.sin(t * 0.35) * 0.08, 0.14 + Math.cos(t * 0.3) * 0.07, 0.44, rgba(0, alphaMain), rgba(1, alphaMid)],
            [0.92 + Math.cos(t * 0.32) * 0.08, 0.16 + Math.sin(t * 0.36) * 0.07, 0.44, rgba(1, alphaMain), rgba(2, alphaMid)],
            [0.14 + Math.cos(t * 0.28 + 1.4) * 0.09, 0.88 + Math.sin(t * 0.31) * 0.07, 0.46, rgba(2, alphaMain), rgba(1, alphaMid)],
            [0.88 + Math.sin(t * 0.34 + 2.0) * 0.08, 0.86 + Math.cos(t * 0.29) * 0.07, 0.44, rgba(3, alphaMain), rgba(2, alphaMid)],
          ]
        : [
            [0.18 + Math.sin(t * 0.42) * 0.16, 0.22 + Math.cos(t * 0.36) * 0.14, 0.52, rgba(0, alphaMain), rgba(1, alphaMid)],
            [0.82 + Math.cos(t * 0.38) * 0.14, 0.24 + Math.sin(t * 0.46) * 0.14, 0.54, rgba(3, alphaMain), rgba(2, alphaMid)],
            [0.52 + Math.sin(t * 0.33 + 2.1) * 0.18, 0.84 + Math.cos(t * 0.41) * 0.12, 0.58, rgba(2, alphaMain), rgba(1, alphaMid)],
            [0.24 + Math.cos(t * 0.35 + 1.2) * 0.14, 0.74 + Math.sin(t * 0.39) * 0.14, 0.48, rgba(1, alphaMain * 0.88), rgba(0, alphaMid)],
          ];

      ctx2d.save();
      ctx2d.globalCompositeOperation = isLight ? "source-over" : "screen";
      for (let i = 0; i < clouds.length; i++) {
        const [bx, by, rad, c0, c1] = clouds[i];
        const pullScale = isGlow ? 0.04 : 0.12;
        const pullX = (nx - bx) * pullScale * cursorAlpha * mStr;
        const pullY = (ny - by) * pullScale * cursorAlpha * mStr;
        const cx = (bx + pullX) * w;
        const cy = (by + pullY) * h;
        const r = diag * rad;
        const g = ctx2d.createRadialGradient(cx, cy, 0, cx, cy, r);
        g.addColorStop(0, c0);
        g.addColorStop(0.55, c1);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx2d.fillStyle = g;
        ctx2d.beginPath();
        ctx2d.arc(cx, cy, r, 0, Math.PI * 2);
        ctx2d.fill();
      }
      if (cursorAlpha * mStr > 0.003) {
        const g = ctx2d.createRadialGradient(cursorX, cursorY, 0, cursorX, cursorY, 96);
        g.addColorStop(0, rgba(isLight ? 2 : 0, 0.22));
        g.addColorStop(0.5, rgba(3, 0.1));
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx2d.globalAlpha = cursorAlpha * mStr;
        ctx2d.fillStyle = g;
        ctx2d.beginPath();
        ctx2d.arc(cursorX, cursorY, 96, 0, Math.PI * 2);
        ctx2d.fill();
      }
      ctx2d.restore();
    };

    const drawFrame = (dt: number, nowMs: number = performance.now()) => {
      const cfg = configRef.current;
      const safeDt = Math.max(dt, 0.001);
      // 20% of original max flow speed
      const speedFactor =
        Math.max(0, Math.min(1, cfg.flowSpeed / 100)) * 1.15 * MAX_FLOW_SPEED_SCALE;
      flowTime += dt * speedFactor;

      const targetLight = toneRef.current === "light" ? 1 : 0;
      const targetGlow = effectStyleRef.current === "glow" ? 1 : 0;
      // 20% of original max mouse interaction strength
      const targetMouseStrength =
        Math.max(0, Math.min(1, cfg.mouseStrength / 100)) * MAX_MOUSE_STRENGTH_SCALE;
      const targetColors = cfg.colors.map(hexToRgb01);

      if (dt === 0) {
        lightBlend = targetLight;
        glowBlend = targetGlow;
        currentMouseStrength = targetMouseStrength;
        for (let i = 0; i < 4; i++) {
          curColors[i * 3] = targetColors[i][0];
          curColors[i * 3 + 1] = targetColors[i][1];
          curColors[i * 3 + 2] = targetColors[i][2];
        }
      } else {
        const blendRate = 1 - Math.exp(-8.0 * safeDt);
        lightBlend += (targetLight - lightBlend) * blendRate;
        glowBlend += (targetGlow - glowBlend) * blendRate;
        currentMouseStrength += (targetMouseStrength - currentMouseStrength) * blendRate;
        for (let i = 0; i < 4; i++) {
          curColors[i * 3] += (targetColors[i][0] - curColors[i * 3]) * blendRate;
          curColors[i * 3 + 1] += (targetColors[i][1] - curColors[i * 3 + 1]) * blendRate;
          curColors[i * 3 + 2] += (targetColors[i][2] - curColors[i * 3 + 2]) * blendRate;
        }
      }

      // Two-pole critically-damped cursor smoothing so movement glides without stepping
      const midRate = 1 - Math.exp(-14.0 * safeDt);
      const followRate = 1 - Math.exp(-9.5 * safeDt);
      const alphaTarget = pointerInside && !reducedMotion && targetMouseStrength > 0.0005 ? 1 : 0;
      const alphaRate = 1 - Math.exp(-(pointerInside ? 7.5 : 4.0) * safeDt);
      prevCursorX = cursorX;
      prevCursorY = cursorY;
      smoothMidX += (targetX - smoothMidX) * midRate;
      smoothMidY += (targetY - smoothMidY) * midRate;
      cursorX += (smoothMidX - cursorX) * followRate;
      cursorY += (smoothMidY - cursorY) * followRate;
      cursorAlpha += (alphaTarget - cursorAlpha) * alphaRate;

      const invW = 1 / Math.max(1, width);
      const invH = 1 / Math.max(1, height);
      const instVx = dt > 0.0005 ? ((cursorX - prevCursorX) * invW) / safeDt : 0;
      const instVy = dt > 0.0005 ? ((cursorY - prevCursorY) * invH) / safeDt : 0;
      const velLerp = 1 - Math.exp(-7.5 * safeDt);
      smoothVx += (Math.max(-2.5, Math.min(2.5, instVx)) - smoothVx) * velLerp;
      smoothVy += (Math.max(-2.5, Math.min(2.5, instVy)) - smoothVy) * velLerp;

      // Emit fluid wake impulses only in fluid mode
      if (
        !reducedMotion &&
        pointerInside &&
        dt > 0 &&
        targetMouseStrength > 0.0005 &&
        effectStyleRef.current === "fluid"
      ) {
        const moved = Math.hypot(cursorX - lastEmitX, cursorY - lastEmitY);
        if (moved > 5) {
          const slot = trail[trailCursor];
          slot.x = cursorX * invW;
          slot.y = 1 - cursorY * invH;
          slot.vx = smoothVx * 0.55;
          slot.vy = -smoothVy * 0.55;
          slot.energy = Math.min(1, 0.55 + Math.hypot(smoothVx, smoothVy) * 0.7);
          trailCursor = (trailCursor + 1) % TRAIL_COUNT;
          lastEmitX = cursorX;
          lastEmitY = cursorY;
        }
      }

      const energyDecay = Math.exp(-1.75 * safeDt);
      const velDecay = Math.exp(-2.6 * safeDt);
      for (let i = 0; i < TRAIL_COUNT; i++) {
        const item = trail[i];
        if (item.energy > 0.0005) {
          item.energy *= energyDecay;
          item.vx *= velDecay;
          item.vy *= velDecay;
          if (item.energy < 0.001) item.energy = 0;
        }
        const base = i * 4;
        trailVecBuf[base] = item.x;
        trailVecBuf[base + 1] = item.y;
        trailVecBuf[base + 2] = item.vx;
        trailVecBuf[base + 3] = item.vy;
        trailEnergyBuf[i] = item.energy;
      }

      for (let i = ripples.length - 1; i >= 0; i--) {
        ripples[i].age += dt;
        if (ripples[i].age >= ripples[i].duration) {
          ripples.splice(i, 1);
        }
      }
      for (let i = 0; i < MAX_RIPPLES; i++) {
        const base = i * 4;
        if (i < ripples.length) {
          const r = ripples[i];
          rippleBuf[base] = r.x;
          rippleBuf[base + 1] = r.y;
          rippleBuf[base + 2] = Math.min(1, r.age / r.duration);
          rippleBuf[base + 3] = 1;
        } else {
          rippleBuf[base] = 0;
          rippleBuf[base + 1] = 0;
          rippleBuf[base + 2] = 0;
          rippleBuf[base + 3] = 0;
        }
      }

      if (gl && program && loc && !gl.isContextLost()) {
        gl.useProgram(program);
        gl.uniform2f(loc.resolution, canvas.width, canvas.height);
        gl.uniform1f(loc.time, flowTime);
        gl.uniform1f(loc.light, lightBlend);
        gl.uniform1f(loc.glowMode, glowBlend);
        gl.uniform1f(loc.mouseStrength, currentMouseStrength);
        gl.uniform3f(loc.c0, curColors[0], curColors[1], curColors[2]);
        gl.uniform3f(loc.c1, curColors[3], curColors[4], curColors[5]);
        gl.uniform3f(loc.c2, curColors[6], curColors[7], curColors[8]);
        gl.uniform3f(loc.c3, curColors[9], curColors[10], curColors[11]);
        gl.uniform2f(loc.mouse, cursorX * invW, 1 - cursorY * invH);
        gl.uniform2f(loc.mouseVel, smoothVx * 0.45, -smoothVy * 0.45);
        gl.uniform1f(loc.cursorAlpha, cursorAlpha);
        gl.uniform4fv(loc.trail, trailVecBuf);
        gl.uniform1fv(loc.trailEnergy, trailEnergyBuf);
        gl.uniform4fv(loc.ripples, rippleBuf);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      } else {
        drawCanvas2DFallback(flowTime);
      }

      syncRootCssVars();
      syncSurfaceHighlight(nowMs);
    };

    renderStaticRef.current = () => {
      if (reducedMotion || !running) {
        drawFrame(0);
      }
    };

    const tick = (now: number) => {
      if (!running) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;
      drawFrame(dt, now);
      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (running || reducedMotion || document.hidden) return;
      running = true;
      lastTs = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };

    const stopLoop = () => {
      running = false;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      targetX = e.clientX;
      targetY = e.clientY;
      if (!pointerInside) {
        pointerInside = true;
        // If invisible, seed smoothed cursor cleanly at entry point so it fades in without jumping
        if (cursorAlpha < 0.02) {
          smoothMidX = targetX;
          smoothMidY = targetY;
          cursorX = targetX;
          cursorY = targetY;
          prevCursorX = targetX;
          prevCursorY = targetY;
        }
        lastEmitX = cursorX;
        lastEmitY = cursorY;
      }

      if (configRef.current.mouseStrength <= 0) {
        clearLitSurface();
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      const nextSurface = targetEl?.closest?.(PRISM_SURFACE_SELECTOR) as HTMLElement | null;
      if (nextSurface !== litSurface) {
        clearLitSurface();
        if (nextSurface) {
          litSurface = nextSurface;
          litSurface.setAttribute("data-prism-lit", "true");
          litSurfaceRect = litSurface.getBoundingClientRect();
          litRectUpdatedAt = performance.now();
        }
      }
      if (reducedMotion) {
        smoothMidX = targetX;
        smoothMidY = targetY;
        cursorX = targetX;
        cursorY = targetY;
        syncSurfaceHighlight(performance.now());
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (reducedMotion) return;
      if (configRef.current.mouseStrength <= 0) return;
      if (e.button !== 0 && e.pointerType === "mouse") return;
      targetX = e.clientX;
      targetY = e.clientY;
      pointerInside = true;

      const nx = e.clientX / Math.max(1, width);
      const ny = 1 - e.clientY / Math.max(1, height);

      ripples.push({
        x: nx,
        y: ny,
        age: 0,
        duration: 1.05,
      });
      if (ripples.length > MAX_RIPPLES) {
        ripples.shift();
      }

      if (effectStyleRef.current === "fluid") {
        const slot = trail[trailCursor];
        slot.x = nx;
        slot.y = ny;
        slot.vx = smoothVx * 0.35;
        slot.vy = -smoothVy * 0.35;
        slot.energy = 1;
        trailCursor = (trailCursor + 1) % TRAIL_COUNT;
      }
    };

    const onPointerLeave = () => {
      pointerInside = false;
      clearLitSurface();
    };

    const onScrollInvalidate = () => {
      litSurfaceRect = null;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else if (!reducedMotion) {
        startLoop();
      }
    };

    const onReducedMotionChange = (e: MediaQueryListEvent) => {
      reducedMotion = e.matches;
      if (reducedMotion) {
        stopLoop();
        ripples.length = 0;
        cursorAlpha = 0;
        drawFrame(0);
      } else {
        startLoop();
      }
    };

    const onContextLost = (e: Event) => {
      e.preventDefault();
    };

    const onContextRestored = () => {
      if (initWebGL()) {
        resize();
        drawFrame(0);
      }
    };

    applyPrismCssPalette(rootEl, configRef.current, effectStyleRef.current);
    rootEl.style.setProperty("--prism-mx", `${(width * 0.5).toFixed(1)}px`);
    rootEl.style.setProperty("--prism-my", `${(height * 0.45).toFixed(1)}px`);
    rootEl.style.setProperty("--prism-mx-pct", "50%");
    rootEl.style.setProperty("--prism-my-pct", "45%");
    rootEl.style.setProperty("--prism-cursor-alpha", "0");
    rootEl.style.setProperty("--prism-tilt-angle", "126deg");

    resize();
    drawFrame(0);

    window.addEventListener("resize", resize, { passive: true });
    window.addEventListener("scroll", onScrollInvalidate, { passive: true, capture: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    document.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("blur", onPointerLeave, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    reducedMotionMql?.addEventListener?.("change", onReducedMotionChange);
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);

    if (!reducedMotion && !document.hidden) {
      startLoop();
    }

    return () => {
      stopLoop();
      renderStaticRef.current = null;
      clearLitSurface();
      window.removeEventListener("resize", resize);
      window.removeEventListener("scroll", onScrollInvalidate, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("blur", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      reducedMotionMql?.removeEventListener?.("change", onReducedMotionChange);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);

      if (gl) {
        if (vertexBuffer) gl.deleteBuffer(vertexBuffer);
        if (program) gl.deleteProgram(program);
      }

      delete rootEl.dataset.prismEffect;
      rootEl.style.removeProperty("--prism-mx");
      rootEl.style.removeProperty("--prism-my");
      rootEl.style.removeProperty("--prism-mx-pct");
      rootEl.style.removeProperty("--prism-my-pct");
      rootEl.style.removeProperty("--prism-cursor-alpha");
      rootEl.style.removeProperty("--prism-tilt-angle");
      rootEl.style.removeProperty("--prism-card-lit-opacity");
      rootEl.style.removeProperty("--prism-flow-play");
      rootEl.style.removeProperty("--prism-flow-dur");
      rootEl.style.removeProperty("--prism-flow-dur-fast");
      for (let i = 0; i < 4; i++) {
        rootEl.style.removeProperty(`--prism-c${i}`);
        rootEl.style.removeProperty(`--prism-c${i}-rgb`);
        rootEl.style.removeProperty(`--prism-accent-${i}`);
      }
    };
  }, []);

  return (
    <div
      className="cy-prism-atmosphere"
      data-effect-style={effectStyle}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="cy-prism-atmosphere-canvas" />
      <div className="cy-prism-atmosphere-cursor" />
    </div>
  );
};
