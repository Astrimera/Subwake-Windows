// From-scratch WebGL2 3D Rendering Engine v2
// Features:
// - 2048px Texel-Snapped PCF Soft Shadows
// - Procedural Sky Dome + Clouds + Stars + Aurora Borealis + Sun/Moon Halo
// - 10 Procedural World-Space PBR Material Shaders (Flagstone, Marble, Wood, Plaster/Brick,
//   Roof Tiles, Grass/Turf, Luminous Stained Glass, Brass/Gold, Piano Lacquer, Stylized Matte)
// - Dedicated Additive Volumetric God Rays / Light Shafts Pass
// - Interactive Ripple Water, Aurora Ocean Reflections & Cascading Waterfall Shader
// - Hardware Instanced 3D Particles + MSAA + Separable Bloom + ACES Filmic Tone Mapping

import { Mat4, Vec3, clamp } from './math.js';
import { MeshBuilder, VERTEX_FLOATS } from './geometry.js';

const SHADOW_SIZE = 2048;
const MAX_POINT_LIGHTS = 10;
const MAX_RIPPLES = 14;
const MAX_PARTICLES = 1500;

// ================================== SHADERS ==================================

const SHADOW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
uniform mat4 uLightVP;
uniform mat4 uModel;
void main() {
  gl_Position = uLightVP * uModel * vec4(aPos, 1.0);
}
`;

const SHADOW_FS = `#version 300 es
precision mediump float;
void main() {}
`;

const SKY_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.9999, 1.0);
}
`;

const SKY_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;

uniform mat4 uInvViewProj;
uniform vec3 uCameraPos;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform float uStarAlpha;
uniform float uAuroraAlpha;
uniform float uAudioEnergy;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise2(p);
    p = p * 2.04 + vec2(13.1, 7.7);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec4 ndc = vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
  vec4 worldH = uInvViewProj * ndc;
  vec3 dir = normalize(worldH.xyz / worldH.w - uCameraPos);

  float h = dir.y;
  vec3 col;
  if (h >= 0.0) {
    col = mix(uSkyHorizon, uSkyZenith, pow(clamp(h, 0.0, 1.0), 0.50));
  } else {
    col = mix(uSkyHorizon, uSkyGround, pow(clamp(-h, 0.0, 1.0), 0.45));
  }

  // Sun / Moon atmospheric scattering + glowing disc
  vec3 sunD = normalize(uSunDir);
  float sunDot = max(dot(dir, sunD), 0.0);
  float halo = pow(sunDot, 9.0) * 0.45 + pow(sunDot, 56.0) * 0.62;
  float disc = smoothstep(0.9962, 0.9984, sunDot);
  col += uSunColor * (halo + disc * 1.45);

  // Layered stylized painterly clouds (Ghibli / VALORANT sunset & golden-hour skies)
  if (h > -0.02) {
    vec2 cloudUv = dir.xz / (max(h, 0.0) + 0.22) * 0.85 + vec2(uTime * 0.008, -uTime * 0.005);
    float c1 = fbm(cloudUv);
    float c2 = fbm(cloudUv * 2.1 - vec2(uTime * 0.012, 0.0));
    float c3 = fbm(cloudUv * 0.45 + vec2(4.2, 1.9));
    float density = c1 * 0.62 + c2 * 0.26 + c3 * 0.24;
    float cMask = smoothstep(0.50, 0.74, density) * smoothstep(-0.01, 0.14, h) * (1.0 - smoothstep(0.50, 0.88, h));
    float rimLit = smoothstep(0.46, 0.78, c1 - c2 * 0.35 + pow(sunDot, 2.0) * 0.45);
    vec3 cloudShadow = mix(uSkyZenith * 1.15, uSkyHorizon * 0.92, 0.65);
    vec3 cloudBright = mix(uSkyHorizon * 1.16, uSunColor * 1.12, 0.45 + 0.42 * pow(sunDot, 2.5));
    vec3 cloudCol = mix(cloudShadow, cloudBright, rimLit);
    col = mix(col, cloudCol, cMask * 0.56 * (1.0 - uStarAlpha * 0.82));
  }

  // Multi-layer Starfield & Shooting Meteor (Act IV)
  if (uStarAlpha > 0.01 && h > -0.16) {
    vec2 sUv = dir.xz / (abs(h) + 0.32) * 42.0;
    vec2 cell = floor(sUv);
    vec2 f = fract(sUv) - 0.5;
    float rnd = hash21(cell);
    if (rnd > 0.935) {
      vec2 jitter = (vec2(hash21(cell + 19.3), hash21(cell + 71.7)) - 0.5) * 0.55;
      float d = length(f - jitter);
      float twinkle = 0.62 + 0.38 * sin(uTime * (2.4 + rnd * 6.5) + rnd * 40.0);
      float star = smoothstep(0.15, 0.02, d) * twinkle;
      vec3 starTint = mix(vec3(0.75, 0.88, 1.0), vec3(1.0, 0.92, 0.74), fract(rnd * 37.0));
      col += starTint * star * uStarAlpha * smoothstep(-0.16, 0.06, h) * 1.45;
    }
  }

  // Undulating Emerald-Cyan-Violet Aurora Borealis Curtains (Act IV)
  if (uAuroraAlpha > 0.01 && h > -0.16) {
    vec2 aUv = dir.xz / (max(h + 0.22, 0.08));
    float w1 = sin(aUv.x * 1.35 + uTime * 0.34 + sin(aUv.y * 0.72 - uTime * 0.22));
    float r1 = exp(-abs(aUv.y * 0.78 + w1 * 0.65 - 0.32) * 2.1);
    float s1 = 0.55 + 0.45 * noise2(vec2(aUv.x * 5.2 + uTime * 0.22, (h + 0.2) * 4.2));

    float w2 = cos(aUv.x * 0.98 - uTime * 0.26 + sin(aUv.y * 0.9 + uTime * 0.18));
    float r2 = exp(-abs(aUv.y * 0.7 + w2 * 0.75 + 0.42) * 2.0);
    float s2 = 0.55 + 0.45 * noise2(vec2(aUv.x * 4.4 - uTime * 0.18, (h + 0.2) * 3.6));

    vec3 cA = mix(vec3(0.12, 0.96, 0.74), vec3(0.30, 0.68, 1.0), clamp((h + 0.15) * 1.5, 0.0, 1.0));
    vec3 cB = mix(vec3(0.74, 0.34, 1.0), vec3(0.20, 0.92, 0.96), clamp((h + 0.15) * 1.3, 0.0, 1.0));
    float vFade = smoothstep(-0.16, 0.07, h) * (1.0 - smoothstep(0.55, 0.92, h));
    col += (cA * r1 * s1 + cB * r2 * s2 * 0.88) * vFade * uAuroraAlpha * (0.82 + uAudioEnergy * 0.42);
  }

  outColor = vec4(col, 1.0);
}
`;

// Main Forward-Lit PBR-Stylized Shader with 10 World-Space Procedural Material Patterns!
const MAIN_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
layout(location = 3) in float aEmissive;
layout(location = 4) in float aRoughness;
layout(location = 5) in float aMatId;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat4 uLightVP;

out vec3 vWorldPos;
out vec3 vLocalPos;
out vec3 vNormal;
out vec3 vColor;
out float vEmissive;
out float vRoughness;
out float vMatId;
out vec4 vLightPos;

void main() {
  vLocalPos = aPos;
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(mat3(uModel) * aNormal);
  vColor = aColor;
  vEmissive = aEmissive;
  vRoughness = aRoughness;
  vMatId = aMatId;
  vLightPos = uLightVP * vec4(wp.xyz + vNormal * 0.12, 1.0);
  gl_Position = uViewProj * wp;
}
`;

const MAIN_FS = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vLocalPos;
in vec3 vNormal;
in vec3 vColor;
in float vEmissive;
in float vRoughness;
in float vMatId;
in vec4 vLightPos;

out vec4 outColor;

uniform sampler2D uShadowMap;
uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyAmbient;
uniform vec3 uGroundAmbient;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uHeightFogY;
uniform float uHeightFogDensity;
uniform vec4 uTint;
uniform vec3 uEmissiveTint;
uniform float uTime;

uniform int uPointLightCount;
uniform vec4 uPointLightPos[${MAX_POINT_LIGHTS}];
uniform vec4 uPointLightCol[${MAX_POINT_LIGHTS}];

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.5);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float calcShadow(vec4 lightSpacePos, float ndotl) {
  vec3 proj = lightSpacePos.xyz / lightSpacePos.w;
  proj = proj * 0.5 + 0.5;
  if (proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0 || proj.z > 1.0) {
    return 1.0;
  }
  float bias = max(0.0017 * (1.0 - ndotl), 0.00045);
  vec2 texel = vec2(1.42 / ${SHADOW_SIZE}.0);
  float shadow = 0.0;
  for (int x = -1; x <= 1; x++) {
    for (int y = -1; y <= 1; y++) {
      float depth = texture(uShadowMap, proj.xy + vec2(x, y) * texel).r;
      shadow += (proj.z - bias > depth) ? 0.0 : 1.0;
    }
  }
  return shadow / 9.0;
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 L = normalize(uSunDir);

  vec3 baseCol = vColor * uTint.rgb;
  float rough = clamp(vRoughness, 0.05, 1.0);
  float em = vEmissive + uTint.a;

  // Triplanar-style UV pick based on dominant normal axis
  vec2 uv = abs(N.y) > 0.65 ? vWorldPos.xz : (abs(N.x) > 0.65 ? vWorldPos.zy : vWorldPos.xy);
  int mid = int(vMatId + 0.5);

  if (mid == 1) {
    // Smooth Monument-Valley limestone / sandstone ashlar courses (warm-cool block variation, subtle soft seams!)
    vec2 p = uv * 0.42;
    float row = floor(p.y);
    p.x += mod(row, 2.0) * 0.47;
    vec2 cell = floor(p);
    vec2 f = fract(p);
    float edge = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    float grout = smoothstep(0.015, 0.05, edge);
    float tileVar = 0.94 + 0.10 * hash21(cell);
    float grain = 0.96 + 0.07 * vnoise(uv * 2.4);
    baseCol *= mix(0.84, tileVar * grain, grout);
    rough = mix(0.86, rough, grout);
  } else if (mid == 2) {
    // Luxurious Palace Marble with subtle organic satin veining & fine chamfer seams
    vec2 p = uv * 0.30;
    vec2 cell = floor(p);
    vec2 f = fract(p);
    float edge = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    float grout = smoothstep(0.010, 0.032, edge);
    float vein = sin(uv.x * 0.85 + uv.y * 0.65 + vnoise(uv * 0.95) * 4.2) * 0.5 + 0.5;
    vein = smoothstep(0.78, 0.97, vein);
    float tileTint = 0.96 + 0.07 * hash21(cell);
    vec3 veined = mix(baseCol * tileTint, baseCol * vec3(1.16, 1.08, 0.96) + vec3(0.04, 0.03, 0.01), vein * 0.32);
    baseCol = mix(baseCol * 0.76, veined, grout);
    rough = mix(0.56, 0.19, grout);
  } else if (mid == 3) {
    // Warm Timber / Cedar Planks: refined wood grain
    vec2 p = vec2(uv.x * 0.38, uv.y * 1.8);
    float plankId = floor(p.y);
    float seamY = smoothstep(0.02, 0.07, min(fract(p.y), 1.0 - fract(p.y)));
    float grain = 0.94 + 0.10 * vnoise(vec2(uv.x * 1.2, uv.y * 10.0));
    float shade = 0.93 + 0.12 * hash21(vec2(plankId, floor(p.x)));
    baseCol *= mix(0.76, shade * grain, seamY);
  } else if (mid == 4) {
    // Warm Stucco / Plaster Wall
    float stucco = 0.94 + 0.10 * vnoise(uv * 1.8);
    baseCol *= stucco;
  } else if (mid == 5) {
    // Sculpted Architectural Clay Roof Tiles (clean subtle ribbing)
    float rib = sin(uv.x * 11.0) * 0.5 + 0.5;
    float course = fract(uv.y * 2.6);
    float lap = smoothstep(0.04, 0.16, course);
    baseCol *= (0.88 + 0.16 * rib) * mix(0.82, 1.04, lap);
  } else if (mid == 6) {
    // Ghibli / Zelda Painterly Sunlit Meadow Turf with soft sunlit light-pools & tiny wildflower / sakura flecks!
    float patchN = vnoise(uv * 0.11);
    float fineN = vnoise(uv * 0.52);
    vec3 warmSunTint = vec3(1.16, 1.11, 0.80);
    vec3 coolShadeTint = vec3(0.78, 0.95, 0.94);
    baseCol *= mix(coolShadeTint, warmSunTint, smoothstep(0.24, 0.78, patchN * 0.74 + fineN * 0.26));
    if (N.y > 0.84) {
      vec2 fc = floor(uv * 1.45);
      vec2 ff = fract(uv * 1.45) - 0.5;
      float fh = hash21(fc);
      if (fh > 0.89) {
        vec2 foff = (vec2(hash21(fc + 11.7), hash21(fc + 37.3)) - 0.5) * 0.55;
        float dotMask = smoothstep(0.16, 0.06, length(ff - foff));
        vec3 petalCol = fh > 0.945 ? vec3(1.0, 0.80, 0.86) : vec3(1.0, 0.94, 0.68);
        baseCol = mix(baseCol, petalCol, dotMask * 0.78);
      }
    }
  } else if (mid == 7) {
    // Rich Deep Jewel-Toned Gothic Stained-Glass Lancet Mosaic
    vec2 gp = uv * 1.45;
    vec2 cell = floor(gp);
    vec2 f = fract(gp);
    float lead = smoothstep(0.06, 0.13, min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)));
    float rosette = abs(length(fract(uv * 0.42) - 0.5) - 0.32);
    float ringLead = smoothstep(0.025, 0.055, rosette);
    float hVal = hash21(cell);
    vec3 jewel;
    if (hVal < 0.28) jewel = vec3(0.86, 0.09, 0.22);
    else if (hVal < 0.56) jewel = vec3(0.08, 0.34, 0.92);
    else if (hVal < 0.80) jewel = vec3(0.95, 0.58, 0.06);
    else jewel = vec3(0.06, 0.68, 0.48);
    float shimmer = 0.88 + 0.12 * sin(uTime * 1.6 + hVal * 12.0);
    float glassMask = lead * ringLead;
    baseCol = mix(vec3(0.04, 0.04, 0.07), jewel * shimmer, glassMask);
    em = mix(0.0, 1.15, glassMask);
    rough = 0.14;
  } else if (mid == 8) {
    // Brushed Antique Brass / Royal Gold Metal
    float sheen = 0.94 + 0.10 * vnoise(uv * 3.5);
    baseCol *= sheen;
    rough = 0.24;
  } else if (mid == 9) {
    // Glossy Lacquer / Polished Obsidian & Starlit Crystal
    float gloss = 0.96 + 0.06 * vnoise(uv * 2.0);
    baseCol *= gloss;
    rough = 0.16;
  } else if (mid == 10) {
    // Sleek Tokyo-Split Urban Stone Paving & Architectural Slate (warm-cool slab subtlety, zero wireframe!)
    vec2 p = uv * 0.34;
    float row = floor(p.y);
    p.x += mod(row, 2.0) * 0.5;
    vec2 cell = floor(p);
    vec2 f = fract(p);
    float seam = smoothstep(0.010, 0.032, min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y)));
    float slabVar = 0.93 + 0.13 * hash21(cell);
    float micro = 0.96 + 0.08 * vnoise(uv * 2.1);
    baseCol *= mix(0.80, slabVar * micro, seam);
    rough = mix(0.74, 0.44, seam);
  } else if (mid == 11) {
    // Sculpted Volcanic Basalt with delicate ember hairline fissures (concentrated near low lava levels — NO cheese blobs!)
    float n1 = vnoise(uv * 0.48);
    float n2 = vnoise(uv * 1.45 + vec2(3.1, 7.4));
    float ridge = abs(n1 - 0.5) * 2.0 + abs(n2 - 0.5) * 0.35;
    float elevFade = smoothstep(3.8, -1.2, vWorldPos.y) * smoothstep(0.45, 0.88, abs(N.y));
    float crack = (1.0 - smoothstep(0.012, 0.055, ridge)) * elevFade;
    float pulse = 0.85 + 0.15 * sin(uTime * 2.6 + uv.x * 0.25);
    vec3 magma = mix(vec3(0.95, 0.22, 0.03), vec3(1.0, 0.62, 0.14), crack) * pulse;
    float rockGrain = 0.88 + 0.20 * vnoise(uv * 0.9);
    baseCol = mix(baseCol * rockGrain, magma, crack * 0.92);
    em = mix(em, 1.15, crack);
    rough = mix(0.82, 0.28, crack);
  } else {
    float micro = 0.96 + 0.07 * vnoise(uv * 1.6);
    baseCol *= micro;
  }

  // Stylized Art-Directed Three-Tone Lighting (Warm Key Sun vs Rich Colored Shadows + Rim!)
  float hemi = N.y * 0.5 + 0.5;
  float ndotl = max(dot(N, L), 0.0);
  float wrapDiff = smoothstep(-0.16, 0.92, dot(N, L));
  float vis = calcShadow(vLightPos, ndotl);
  float lightFactor = wrapDiff * vis;

  // Cool/colored shadow fill instead of muddy grey darkening!
  vec3 shadowFill = mix(uGroundAmbient * 0.92, uSkyAmbient * 0.95, hemi);
  float backFill = max(dot(N, normalize(vec3(-L.x, 0.36, -L.z))), 0.0);
  shadowFill += uSkyAmbient * backFill * 0.28;

  // Blend smoothly from colored shadow fill to warm directional key light
  vec3 directLight = uSunColor * (0.92 * lightFactor);
  vec3 lighting = shadowFill * mix(1.0, 0.58, lightFactor) + directLight;
  // Subtle upward sculptural gradient so top planes read crisply against shaded side planes
  lighting *= mix(0.88, 1.08, hemi);

  // Soft stylized specular highlight (boosted metallic tint on brass/gold)
  vec3 H = normalize(L + V);
  float shininess = mix(96.0, 14.0, rough);
  float specStr = mix(0.62, 0.05, rough) * (mid == 8 ? 1.45 : 1.0);
  float spec = pow(max(dot(N, H), 0.0), shininess) * specStr * vis;
  vec3 specTint = mid == 8 ? mix(uSunColor, baseCol, 0.5) : uSunColor;

  // Illustrative Fresnel Rim Light for crisp silhouettes against fog & sky
  float rim = pow(1.0 - max(dot(N, V), 0.0), 3.0) * (0.24 + 0.14 * wrapDiff) * (1.0 - rough * 0.38);
  vec3 rimCol = mix(uSkyAmbient, uSunColor, 0.65) * rim;

  vec3 lit = baseCol * lighting + specTint * spec + rimCol;

  // Dynamic Point Lights (lanterns, candles, line glow, checkpoints, altar!)
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    if (i >= uPointLightCount) break;
    vec3 toL = uPointLightPos[i].xyz - vWorldPos;
    float d = length(toL);
    float rad = uPointLightPos[i].w;
    if (d < rad) {
      vec3 pDir = toL / max(d, 0.001);
      float att = pow(1.0 - d / rad, 2.0);
      float pNdotL = max(dot(N, pDir), 0.18);
      lit += baseCol * uPointLightCol[i].rgb * (uPointLightCol[i].w * att * pNdotL);
    }
  }

  lit += baseCol * em + uEmissiveTint;

  // Distance fog + valley height mist
  float dist = length(uCameraPos - vWorldPos);
  float distFog = 1.0 - exp(-pow(dist * uFogDensity, 1.65));
  float heightBelow = max(uHeightFogY - vWorldPos.y, 0.0);
  float heightFog = 1.0 - exp(-heightBelow * uHeightFogDensity);
  float fogAmt = clamp(max(distFog, heightFog * 0.85), 0.0, 0.96);

  vec3 viewDir = normalize(vWorldPos - uCameraPos);
  float sunFog = pow(max(dot(viewDir, L), 0.0), 5.5) * 0.30;
  vec3 finalFog = mix(uFogColor, uSunColor, sunFog);

  outColor = vec4(mix(lit, finalFog, fogAmt), 1.0);
}
`;

// Dedicated Volumetric God Rays / Cathedral Stained-Glass Sunbeams Shader!
const BEAM_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
layout(location = 3) in float aEmissive; // alpha gradient along beam (0 at bottom/top -> 1 at core)

uniform mat4 uViewProj;
uniform mat4 uModel;

out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out float vAlpha;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(mat3(uModel) * aNormal);
  vColor = aColor;
  vAlpha = aEmissive;
  gl_Position = uViewProj * wp;
}
`;

const BEAM_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in float vAlpha;
out vec4 outColor;

uniform vec3 uCameraPos;
uniform float uTime;

void main() {
  vec3 V = normalize(uCameraPos - vWorldPos);
  // Silky radial cylindrical edge falloff (zero sharp quad borders!)
  float edgeFade = pow(clamp(abs(dot(normalize(vNormal), V)), 0.0, 1.0), 2.1);
  float dustShimmer = 0.88 + 0.12 * sin(vWorldPos.y * 0.85 - uTime * 1.4 + vWorldPos.x * 0.4);
  float a = vAlpha * edgeFade * dustShimmer;
  outColor = vec4(vColor * a * 1.45, a);
}
`;

const WATER_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
layout(location = 3) in float aEmissive;
layout(location = 4) in float aRoughness;

uniform mat4 uViewProj;
uniform mat4 uModel;

out vec3 vWorldPos;
out vec3 vNormal;
out vec3 vColor;
out float vWaterfallFlag;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(mat3(uModel) * aNormal);
  vColor = aColor;
  vWaterfallFlag = aRoughness;
  gl_Position = uViewProj * wp;
}
`;

const WATER_FS = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vNormal;
in vec3 vColor;
in float vWaterfallFlag;

out vec4 outColor;

uniform vec3 uCameraPos;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform float uTime;
uniform float uStarAlpha;
uniform float uAuroraAlpha;
uniform float uLavaAlpha;
uniform int uRippleCount;
uniform vec4 uRipples[${MAX_RIPPLES}];

float hash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.5);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

void main() {
  vec3 V = normalize(uCameraPos - vWorldPos);
  vec3 L = normalize(uSunDir);
  float dist = length(uCameraPos - vWorldPos);

  vec3 col;
  float alpha = 0.88;

  if (vWaterfallFlag > 0.5) {
    vec2 uv = vec2((vWorldPos.x + vWorldPos.z) * 0.45, vWorldPos.y * 0.35 + uTime * 4.2);
    float s1 = vnoise(vec2(uv.x * 3.2, uv.y * 1.1));
    float s2 = vnoise(vec2(uv.x * 6.5 - 1.7, uv.y * 2.1 + uTime * 1.9));
    float foam = smoothstep(0.45, 0.84, s1 * 0.65 + s2 * 0.55);
    col = mix(vColor, vec3(0.94, 0.99, 1.0), foam * 0.85);
    col += uSunColor * foam * 0.26;
    alpha = 0.84 + foam * 0.14;
  } else {
    vec2 p = vWorldPos.xz * 0.19;
    float w1 = vnoise(p + vec2(uTime * 0.38, -uTime * 0.24));
    float w2 = vnoise(p * 2.2 - vec2(uTime * 0.26, uTime * 0.45));
    float w3 = vnoise(p * 4.5 + vec2(uTime * 0.55, uTime * 0.32));
    float wave = w1 * 0.5 + w2 * 0.35 + w3 * 0.15;
    vec3 N = normalize(vec3((w1 - 0.5) * 0.08 + (w3 - 0.5) * 0.04, 1.0, (w2 - 0.5) * 0.08 + (w3 - 0.5) * 0.04));

    float rippleGlow = 0.0;
    for (int i = 0; i < ${MAX_RIPPLES}; i++) {
      if (i >= uRippleCount) break;
      vec2 rPos = uRipples[i].xy;
      float age = uRipples[i].z;
      float str = uRipples[i].w;
      float d = length(vWorldPos.xz - rPos);
      float ringR = age * 7.4;
      float ring = exp(-pow((d - ringR) * 1.35, 2.0)) * exp(-age * 1.15) * str;
      float ring2 = exp(-pow((d - max(ringR - 1.6, 0.0)) * 1.6, 2.0)) * exp(-age * 1.45) * str * 0.55;
      rippleGlow += (ring + ring2);
      if (d > 0.01) {
        N.xz += ((vWorldPos.xz - rPos) / d) * (ring - ring2) * 0.34;
      }
    }
    N = normalize(N);

    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.4);
    vec3 reflCol = mix(uSkyHorizon, uSkyZenith, 0.48);
    col = mix(vColor, reflCol, clamp(0.22 + fresnel * 0.56, 0.0, 0.88));

    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 160.0) * 0.65;
    float shimmer = smoothstep(0.74, 0.94, wave) * 0.08;
    col += uSunColor * (spec + shimmer);

    if (uStarAlpha > 0.05) {
      float starSpark = pow(vnoise(vWorldPos.xz * 2.1 + vec2(uTime * 0.14, -uTime * 0.11)), 7.5);
      col += vec3(0.55, 0.90, 1.0) * starSpark * uStarAlpha * 0.95;
    }
    if (uAuroraAlpha > 0.05) {
      vec2 ap = vWorldPos.xz * 0.028;
      float b1 = sin(ap.x * 2.2 + ap.y * 1.1 + uTime * 0.42 + (w1 - 0.5) * 1.1);
      float b2 = cos(ap.x * 1.6 - ap.y * 2.0 - uTime * 0.32 + (w2 - 0.5) * 1.1);
      vec3 aRefl = vec3(0.10, 0.88, 0.72) * exp(-abs(b1) * 3.4) + vec3(0.56, 0.30, 0.96) * exp(-abs(b2) * 3.5) * 0.76;
      col += aRefl * uAuroraAlpha * (0.16 + fresnel * 0.24);
    }

    vec3 rippleCol = mix(vec3(0.95, 0.98, 1.0), vec3(0.45, 0.96, 1.0), uStarAlpha);
    col += rippleCol * rippleGlow * (0.72 + uStarAlpha * 0.95);
    alpha = 0.90 + clamp(fresnel * 0.08 + rippleGlow * 0.08, 0.0, 0.10);

    // Act III Molten Magma River overlay when uLavaAlpha > 0.05!
    if (uLavaAlpha > 0.05) {
      vec2 lp = vWorldPos.xz * 0.16 + vec2(uTime * 0.22, -uTime * 0.16);
      float m1 = vnoise(lp);
      float m2 = vnoise(lp * 2.4 - vec2(uTime * 0.15, uTime * 0.28));
      float flow = m1 * 0.6 + m2 * 0.4;
      float crust = smoothstep(0.42, 0.72, flow);
      vec3 glow = mix(vec3(1.0, 0.18, 0.03), vec3(1.0, 0.76, 0.16), smoothstep(0.18, 0.50, flow));
      vec3 basalt = vec3(0.10, 0.06, 0.08);
      vec3 lavaCol = mix(glow * 1.45, basalt, crust * 0.86);
      col = mix(col, lavaCol, uLavaAlpha);
      alpha = mix(alpha, 0.98, uLavaAlpha);
    }
  }

  // Smooth seamless blend into exact SKY_FS horizon color (eliminates hard horizon cut!)
  float distFog = 1.0 - exp(-pow(dist * uFogDensity, 1.55));
  float horizonBlend = smoothstep(85.0, 215.0, dist);
  vec3 horizonTarget = mix(uFogColor, uSkyHorizon, horizonBlend);
  col = mix(col, horizonTarget, clamp(max(distFog, horizonBlend), 0.0, 1.0));
  outColor = vec4(col, alpha);
}
`;

const PARTICLE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 iPosScale;
layout(location = 3) in vec4 iRot;
layout(location = 4) in vec4 iColor;

uniform mat4 uViewProj;
out vec3 vNormal;
out vec4 vColor;

mat3 eulerMat(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x);
  float cy = cos(r.y), sy = sin(r.y);
  float cz = cos(r.z), sz = sin(r.z);
  return mat3(
    cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz,
    -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz,
    sy * cx, -sx, cy * cx
  );
}

void main() {
  mat3 rm = eulerMat(iRot.xyz);
  vec3 local = vec3(aPos.x, aPos.y * iRot.w, aPos.z) * iPosScale.w;
  vec3 wp = iPosScale.xyz + rm * local;
  vNormal = normalize(rm * aNormal);
  vColor = iColor;
  gl_Position = uViewProj * vec4(wp, 1.0);
}
`;

const PARTICLE_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec4 vColor;
out vec4 outColor;
uniform vec3 uSunDir;
uniform float uAdditive;
void main() {
  if (uAdditive > 0.5) {
    outColor = vec4(vColor.rgb * vColor.a, vColor.a);
  } else {
    float ndl = max(dot(normalize(vNormal), normalize(uSunDir)), 0.0);
    outColor = vec4(vColor.rgb * (0.48 + 0.62 * ndl), vColor.a);
  }
}
`;

const POST_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const BRIGHT_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSceneTex;
uniform float uThreshold;
void main() {
  vec3 c = texture(uSceneTex, vUv).rgb;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float soft = smoothstep(uThreshold, uThreshold + 0.35, lum);
  outColor = vec4(c * soft, 1.0);
}
`;

const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uDir;
void main() {
  vec3 sum = texture(uTex, vUv).rgb * 0.227027;
  sum += texture(uTex, vUv + uDir * 1.0).rgb * 0.1945946;
  sum += texture(uTex, vUv - uDir * 1.0).rgb * 0.1945946;
  sum += texture(uTex, vUv + uDir * 2.0).rgb * 0.1216216;
  sum += texture(uTex, vUv - uDir * 2.0).rgb * 0.1216216;
  sum += texture(uTex, vUv + uDir * 3.0).rgb * 0.054054;
  sum += texture(uTex, vUv - uDir * 3.0).rgb * 0.054054;
  sum += texture(uTex, vUv + uDir * 4.0).rgb * 0.016216;
  sum += texture(uTex, vUv - uDir * 4.0).rgb * 0.016216;
  outColor = vec4(sum, 1.0);
}
`;

const COMPOSITE_FS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uSceneTex;
uniform sampler2D uBloomTex;
uniform float uBloomStrength;
uniform float uExposure;
uniform float uVignette;
uniform float uBeatPulse;

vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec3 scene = texture(uSceneTex, vUv).rgb;
  vec3 bloom = texture(uBloomTex, vUv).rgb;
  float expBoost = uExposure * (1.0 + uBeatPulse * 0.12);
  float bloomBoost = uBloomStrength + uBeatPulse * 0.14;
  vec3 col = acesFilm((scene + bloom * bloomBoost) * expBoost);
  vec2 d = vUv - 0.5;
  col *= clamp(1.0 - dot(d, d) * uVignette, 0.56, 1.0);
  outColor = vec4(col, 1.0);
}
`;

// ================================== RENDERER CLASS ==================================

export class WebGL2Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not supported in this browser.');
    this.gl = gl;

    this.width = 1280;
    this.height = 720;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.viewMat = Mat4.create();
    this.projMat = Mat4.create();
    this.viewProjMat = Mat4.create();
    this.invViewProjMat = Mat4.create();
    this.lightViewMat = Mat4.create();
    this.lightProjMat = Mat4.create();
    this.lightVPMat = Mat4.create();
    this.identityMat = Mat4.create();

    this._initShaders();
    this._initShadowMap();
    this._initPostProcess();
    this._initParticleSystem();
    this.emptyVao = gl.createVertexArray();
    this.resize();
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error(src);
      throw new Error(`Shader compile error: ${gl.getShaderInfoLog(s)}`);
    }
    return s;
  }

  _createProgram(vsSrc, fsSrc) {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    const uniforms = {};
    const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (!info) continue;
      const clean = info.name.replace(/\[0\]$/, '');
      uniforms[clean] = gl.getUniformLocation(prog, info.name);
      uniforms[info.name] = gl.getUniformLocation(prog, info.name);
    }
    return { prog, uniforms };
  }

  _initShaders() {
    this.progShadow = this._createProgram(SHADOW_VS, SHADOW_FS);
    this.progSky = this._createProgram(SKY_VS, SKY_FS);
    this.progMain = this._createProgram(MAIN_VS, MAIN_FS);
    this.progBeam = this._createProgram(BEAM_VS, BEAM_FS);
    this.progWater = this._createProgram(WATER_VS, WATER_FS);
    this.progParticle = this._createProgram(PARTICLE_VS, PARTICLE_FS);
    this.progBright = this._createProgram(POST_VS, BRIGHT_FS);
    this.progBlur = this._createProgram(POST_VS, BLUR_FS);
    this.progComposite = this._createProgram(POST_VS, COMPOSITE_FS);
  }

  _initShadowMap() {
    const gl = this.gl;
    this.shadowFbo = gl.createFramebuffer();
    this.shadowTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, SHADOW_SIZE, SHADOW_SIZE, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _initPostProcess() {
    const gl = this.gl;
    this.msaaSamples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) || 0);
    this.msaaFbo = gl.createFramebuffer();
    this.msaaColorRbo = gl.createRenderbuffer();
    this.msaaDepthRbo = gl.createRenderbuffer();
    this.sceneFbo = gl.createFramebuffer();
    this.sceneTex = gl.createTexture();
    this.bloomFboA = gl.createFramebuffer();
    this.bloomTexA = gl.createTexture();
    this.bloomFboB = gl.createFramebuffer();
    this.bloomTexB = gl.createTexture();
    this.postReady = false;
  }

  _setupTexture(tex, w, h) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  _resizeFramebuffers(w, h) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaFbo);
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaColorRbo);
    if (this.msaaSamples > 1) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.msaaSamples, gl.RGBA8, w, h);
    else gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.msaaColorRbo);

    gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaDepthRbo);
    if (this.msaaSamples > 1) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.msaaSamples, gl.DEPTH24_STENCIL8, w, h);
    else gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, this.msaaDepthRbo);
    const statusMsaa = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

    this._setupTexture(this.sceneTex, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneTex, 0);
    const statusScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER);

    const bw = Math.max(64, Math.floor(w / 4));
    const bh = Math.max(64, Math.floor(h / 4));
    this.bloomW = bw;
    this.bloomH = bh;
    this._setupTexture(this.bloomTexA, bw, bh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexA, 0);
    this._setupTexture(this.bloomTexB, bw, bh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexB, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.postReady = statusMsaa === gl.FRAMEBUFFER_COMPLETE && statusScene === gl.FRAMEBUFFER_COMPLETE;
  }

  _initParticleSystem() {
    const gl = this.gl;
    const mb = new MeshBuilder();
    mb.addBox(0, 0, 0, 1, 1, 1, [1, 1, 1], 0, 0.5);
    const data = mb.build();
    const baseVerts = new Float32Array(data.vertexCount * 6);
    for (let i = 0; i < data.vertexCount; i++) {
      for (let k = 0; k < 6; k++) baseVerts[i * 6 + k] = data.vertices[i * VERTEX_FLOATS + k];
    }

    this.particleVao = gl.createVertexArray();
    gl.bindVertexArray(this.particleVao);

    this.particleBaseVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleBaseVbo);
    gl.bufferData(gl.ARRAY_BUFFER, baseVerts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);

    this.particleIbo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.particleIbo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(data.indices), gl.STATIC_DRAW);
    this.particleIndexCount = data.indexCount;

    this.particleInstanceData = new Float32Array(MAX_PARTICLES * 12);
    this.particleInstanceVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleInstanceVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.particleInstanceData.byteLength, gl.DYNAMIC_DRAW);

    const stride = 48;
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 16);
    gl.vertexAttribDivisor(3, 1);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, stride, 32);
    gl.vertexAttribDivisor(4, 1);
    gl.bindVertexArray(null);
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(320, rect.width || window.innerWidth);
    const cssH = Math.max(200, rect.height || window.innerHeight);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(cssW * this.dpr);
    const h = Math.floor(cssH * this.dpr);
    if (w !== this.width || h !== this.height) {
      this.width = w;
      this.height = h;
      this.canvas.width = w;
      this.canvas.height = h;
      this._resizeFramebuffers(w, h);
    }
  }

  uploadMesh(meshData) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, meshData.vertices, gl.STATIC_DRAW);

    const stride = VERTEX_FLOATS * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride, 24);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 36);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, stride, 40);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 1, gl.FLOAT, false, stride, 44);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, meshData.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return {
      vao, vbo, ibo,
      indexCount: meshData.indexCount,
      destroy() {
        gl.deleteVertexArray(vao);
        gl.deleteBuffer(vbo);
        gl.deleteBuffer(ibo);
      },
    };
  }

  _updateLightMatrix(focusPos, sunDir) {
    const dir = Vec3.normalize(Vec3.create(), sunDir);
    const orthoHalf = 58;
    const lightDist = 78;
    const target = Vec3.copy(Vec3.create(), focusPos);
    const eye = Vec3.addScaled(Vec3.create(), target, dir, lightDist);
    const up = Math.abs(dir[1]) > 0.96 ? [0, 0, 1] : [0, 1, 0];

    Mat4.lookAt(this.lightViewMat, eye, target, up);
    Mat4.ortho(this.lightProjMat, -orthoHalf, orthoHalf, -orthoHalf, orthoHalf, 8, 195);
    Mat4.multiply(this.lightVPMat, this.lightProjMat, this.lightViewMat);

    const ox = this.lightVPMat[12] * (SHADOW_SIZE * 0.5);
    const oy = this.lightVPMat[13] * (SHADOW_SIZE * 0.5);
    this.lightVPMat[12] += (Math.round(ox) - ox) / (SHADOW_SIZE * 0.5);
    this.lightVPMat[13] += (Math.round(oy) - oy) / (SHADOW_SIZE * 0.5);
  }

  renderFrame(scene) {
    const gl = this.gl;
    this.resize();

    const {
      cameraPos, cameraTarget, fovDeg = 46,
      atmosphere, time, audioEnergy = 0, beatPulse = 0,
      shadowFocusPos,
      opaqueDraws,
      waterDraws,
      beamDraws,
      pointLights,
      ripples,
      opaqueParticles,
      additiveParticles,
    } = scene;

    const aspect = this.width / this.height;
    Mat4.perspective(this.projMat, (fovDeg * Math.PI) / 180, aspect, 0.4, 380);
    Mat4.lookAt(this.viewMat, cameraPos, cameraTarget, [0, 1, 0]);
    Mat4.multiply(this.viewProjMat, this.projMat, this.viewMat);
    Mat4.invert(this.invViewProjMat, this.viewProjMat);

    this._updateLightMatrix(shadowFocusPos || cameraTarget, atmosphere.sunDir);

    // 1. SHADOW MAP PASS
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, SHADOW_SIZE, SHADOW_SIZE);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.8, 3.5);
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.progShadow.prog);
    gl.uniformMatrix4fv(this.progShadow.uniforms.uLightVP, false, this.lightVPMat);
    for (let i = 0; i < opaqueDraws.length; i++) {
      const d = opaqueDraws[i];
      if (d.castShadow === false) continue;
      gl.uniformMatrix4fv(this.progShadow.uniforms.uModel, false, d.model || this.identityMat);
      gl.bindVertexArray(d.mesh.vao);
      gl.drawElements(gl.TRIANGLES, d.mesh.indexCount, gl.UNSIGNED_INT, 0);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);

    // 2. MAIN SCENE PASS
    const usePost = this.postReady;
    gl.bindFramebuffer(gl.FRAMEBUFFER, usePost ? this.msaaFbo : null);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(atmosphere.fogColor[0], atmosphere.fogColor[1], atmosphere.fogColor[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // 2a. SKY DOME
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.progSky.prog);
    const su = this.progSky.uniforms;
    gl.uniformMatrix4fv(su.uInvViewProj, false, this.invViewProjMat);
    gl.uniform3fv(su.uCameraPos, cameraPos);
    gl.uniform3fv(su.uSkyZenith, atmosphere.skyZenith);
    gl.uniform3fv(su.uSkyHorizon, atmosphere.skyHorizon);
    gl.uniform3fv(su.uSkyGround, atmosphere.skyGround);
    gl.uniform3fv(su.uSunDir, atmosphere.sunDir);
    gl.uniform3fv(su.uSunColor, atmosphere.sunColor);
    gl.uniform1f(su.uTime, time);
    gl.uniform1f(su.uStarAlpha, atmosphere.starAlpha);
    gl.uniform1f(su.uAuroraAlpha, atmosphere.auroraAlpha);
    gl.uniform1f(su.uAudioEnergy, audioEnergy);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2b. OPAQUE 3D WORLD
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.disable(gl.BLEND);

    gl.useProgram(this.progMain.prog);
    const mu = this.progMain.uniforms;
    gl.uniformMatrix4fv(mu.uViewProj, false, this.viewProjMat);
    gl.uniformMatrix4fv(mu.uLightVP, false, this.lightVPMat);
    gl.uniform3fv(mu.uCameraPos, cameraPos);
    gl.uniform3fv(mu.uSunDir, atmosphere.sunDir);
    gl.uniform3fv(mu.uSunColor, atmosphere.sunColor);
    gl.uniform3fv(mu.uSkyAmbient, atmosphere.skyAmbient);
    gl.uniform3fv(mu.uGroundAmbient, atmosphere.groundAmbient);
    gl.uniform3fv(mu.uFogColor, atmosphere.fogColor);
    gl.uniform1f(mu.uFogDensity, atmosphere.fogDensity);
    gl.uniform1f(mu.uHeightFogY, atmosphere.heightFogY);
    gl.uniform1f(mu.uHeightFogDensity, atmosphere.heightFogDensity);
    gl.uniform1f(mu.uTime, time);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(mu.uShadowMap, 0);

    const plCount = Math.min(pointLights ? pointLights.length : 0, MAX_POINT_LIGHTS);
    gl.uniform1i(mu.uPointLightCount, plCount);
    if (plCount > 0) {
      const posArr = new Float32Array(MAX_POINT_LIGHTS * 4);
      const colArr = new Float32Array(MAX_POINT_LIGHTS * 4);
      for (let i = 0; i < plCount; i++) {
        const pl = pointLights[i];
        posArr[i * 4 + 0] = pl.pos[0]; posArr[i * 4 + 1] = pl.pos[1]; posArr[i * 4 + 2] = pl.pos[2]; posArr[i * 4 + 3] = pl.radius;
        colArr[i * 4 + 0] = pl.color[0]; colArr[i * 4 + 1] = pl.color[1]; colArr[i * 4 + 2] = pl.color[2]; colArr[i * 4 + 3] = pl.intensity;
      }
      gl.uniform4fv(mu.uPointLightPos, posArr);
      gl.uniform4fv(mu.uPointLightCol, colArr);
    }

    const defaultTint = [1, 1, 1, 0];
    const defaultEmissive = [0, 0, 0];
    for (let i = 0; i < opaqueDraws.length; i++) {
      const d = opaqueDraws[i];
      gl.uniformMatrix4fv(mu.uModel, false, d.model || this.identityMat);
      gl.uniform4fv(mu.uTint, d.tint || defaultTint);
      gl.uniform3fv(mu.uEmissiveTint, d.emissiveTint || defaultEmissive);
      gl.bindVertexArray(d.mesh.vao);
      gl.drawElements(gl.TRIANGLES, d.mesh.indexCount, gl.UNSIGNED_INT, 0);
    }

    // 2c. ANIMATED WATER & WATERFALLS
    if (waterDraws && waterDraws.length > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.disable(gl.CULL_FACE);

      gl.useProgram(this.progWater.prog);
      const wu = this.progWater.uniforms;
      gl.uniformMatrix4fv(wu.uViewProj, false, this.viewProjMat);
      gl.uniform3fv(wu.uCameraPos, cameraPos);
      gl.uniform3fv(wu.uSunDir, atmosphere.sunDir);
      gl.uniform3fv(wu.uSunColor, atmosphere.sunColor);
      gl.uniform3fv(wu.uSkyZenith, atmosphere.skyZenith);
      gl.uniform3fv(wu.uSkyHorizon, atmosphere.skyHorizon);
      gl.uniform3fv(wu.uFogColor, atmosphere.fogColor);
      gl.uniform1f(wu.uFogDensity, atmosphere.fogDensity);
      gl.uniform1f(wu.uTime, time);
      gl.uniform1f(wu.uStarAlpha, atmosphere.starAlpha);
      gl.uniform1f(wu.uAuroraAlpha, atmosphere.auroraAlpha);
      gl.uniform1f(wu.uLavaAlpha, atmosphere.lavaAlpha ?? 0.0);

      const rCount = Math.min(ripples ? ripples.length : 0, MAX_RIPPLES);
      gl.uniform1i(wu.uRippleCount, rCount);
      if (rCount > 0) {
        const ripArr = new Float32Array(MAX_RIPPLES * 4);
        for (let i = 0; i < rCount; i++) {
          const r = ripples[i];
          ripArr[i * 4 + 0] = r.x; ripArr[i * 4 + 1] = r.z; ripArr[i * 4 + 2] = r.age; ripArr[i * 4 + 3] = r.strength;
        }
        gl.uniform4fv(wu.uRipples, ripArr);
      }

      for (let i = 0; i < waterDraws.length; i++) {
        const d = waterDraws[i];
        gl.uniformMatrix4fv(wu.uModel, false, d.model || this.identityMat);
        gl.bindVertexArray(d.mesh.vao);
        gl.drawElements(gl.TRIANGLES, d.mesh.indexCount, gl.UNSIGNED_INT, 0);
      }
      gl.depthMask(true);
      gl.enable(gl.CULL_FACE);
    }

    // 2d. VOLUMETRIC GOD RAYS / STAINED-GLASS LIGHT SHAFTS!
    if (beamDraws && beamDraws.length > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);
      gl.disable(gl.CULL_FACE);
      gl.useProgram(this.progBeam.prog);
      const bu = this.progBeam.uniforms;
      gl.uniformMatrix4fv(bu.uViewProj, false, this.viewProjMat);
      gl.uniform3fv(bu.uCameraPos, cameraPos);
      gl.uniform1f(bu.uTime, time);
      for (let i = 0; i < beamDraws.length; i++) {
        const d = beamDraws[i];
        gl.uniformMatrix4fv(bu.uModel, false, d.model || this.identityMat);
        gl.bindVertexArray(d.mesh.vao);
        gl.drawElements(gl.TRIANGLES, d.mesh.indexCount, gl.UNSIGNED_INT, 0);
      }
      gl.depthMask(true);
      gl.enable(gl.CULL_FACE);
    }

    // 2e. INSTANCED PARTICLES
    if (opaqueParticles && opaqueParticles.length > 0) this._drawParticles(opaqueParticles, atmosphere.sunDir, false);
    if (additiveParticles && additiveParticles.length > 0) this._drawParticles(additiveParticles, atmosphere.sunDir, true);

    // 3. POST-PROCESSING (MSAA Blit -> Bloom -> ACES Filmic Tone Map + Vignette)
    if (usePost) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msaaFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.sceneFbo);
      gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.COLOR_BUFFER_BIT, gl.LINEAR);

      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.emptyVao);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.viewport(0, 0, this.bloomW, this.bloomH);
      gl.useProgram(this.progBright.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.uniform1i(this.progBright.uniforms.uSceneTex, 0);
      gl.uniform1f(this.progBright.uniforms.uThreshold, atmosphere.bloomThreshold ?? 0.68);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
      gl.useProgram(this.progBlur.prog);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform1i(this.progBlur.uniforms.uTex, 0);
      gl.uniform2f(this.progBlur.uniforms.uDir, 1.45 / this.bloomW, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexB);
      gl.uniform2f(this.progBlur.uniforms.uDir, 0.0, 1.45 / this.bloomH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.useProgram(this.progComposite.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.uniform1i(this.progComposite.uniforms.uSceneTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform1i(this.progComposite.uniforms.uBloomTex, 1);
      gl.uniform1f(this.progComposite.uniforms.uBloomStrength, atmosphere.bloomStrength ?? 0.42);
      gl.uniform1f(this.progComposite.uniforms.uExposure, atmosphere.exposure ?? 1.08);
      gl.uniform1f(this.progComposite.uniforms.uVignette, 0.32);
      gl.uniform1f(this.progComposite.uniforms.uBeatPulse, beatPulse);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindVertexArray(null);
  }

  _drawParticles(list, sunDir, additive) {
    const gl = this.gl;
    const count = Math.min(list.length, MAX_PARTICLES);
    if (count === 0) return;

    const buf = this.particleInstanceData;
    for (let i = 0; i < count; i++) {
      const p = list[i];
      const o = i * 12;
      buf[o + 0] = p.x; buf[o + 1] = p.y; buf[o + 2] = p.z; buf[o + 3] = p.scale;
      buf[o + 4] = p.rx || 0; buf[o + 5] = p.ry || 0; buf[o + 6] = p.rz || 0; buf[o + 7] = p.stretchY || 1.0;
      buf[o + 8] = p.r; buf[o + 9] = p.g; buf[o + 10] = p.b; buf[o + 11] = clamp(p.alpha, 0, 1.5);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, this.particleInstanceVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, count * 12));

    gl.useProgram(this.progParticle.prog);
    gl.uniformMatrix4fv(this.progParticle.uniforms.uViewProj, false, this.viewProjMat);
    gl.uniform3fv(this.progParticle.uniforms.uSunDir, sunDir);
    gl.uniform1f(this.progParticle.uniforms.uAdditive, additive ? 1.0 : 0.0);

    gl.enable(gl.BLEND);
    if (additive) {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);
    } else {
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(true);
    }
    gl.disable(gl.CULL_FACE);

    gl.bindVertexArray(this.particleVao);
    gl.drawElementsInstanced(gl.TRIANGLES, this.particleIndexCount, gl.UNSIGNED_SHORT, 0, count);

    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
  }
}
