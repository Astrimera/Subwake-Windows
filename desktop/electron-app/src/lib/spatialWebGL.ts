/**
 * Native WebGL2 3D Volumetric UI Mesh Engine (Zero External Dependencies).
 *
 * Renders REAL 3D modeled geometry (extruded rounded-bevel solid prisms with
 * smooth curved corner walls, 45° chamfered front specular rims, directional
 * Blinn-Phong + Fresnel rim lighting, real Z-buffer depth occlusion, SDF soft
 * cast shadows on receiving planes, and an anti-aliased spatial floor grid)
 * synced to the EXACT mathematical pinhole projection of CSS `perspective: 1180px`.
 */

export interface SpatialMeshItem {
  cx: number;         // center X in viewport-centered coords (+right)
  cy: number;         // center Y in viewport-centered coords (+up)
  halfW: number;      // half width in px
  halfH: number;      // half height in px
  zFront: number;     // front face Z in px (+out of screen)
  thickness: number;  // real physical 3D depth along -Z in px
  radius: number;     // true circular corner radius in px
  bevel: number;      // 45° chamfer bevel width in px
  colorFront: [number, number, number, number];
  colorSide: [number, number, number, number];
  emissive: [number, number, number];
  shininess: number;
  shadowPlaneZ?: number; // if set, casts a soft 3D shadow onto this Z plane
  shadowColor?: [number, number, number, number];
}

export interface SpatialCameraState {
  perspective: number;
  yawDeg: number;
  pitchDeg: number;
  camZ: number;
  panX: number;
  panY: number;
  opacity: number;
}

export interface SpatialThemePalette {
  isLight: boolean;
  isPrism: boolean;
  accentRgb: [number, number, number];
  bubbleRgb: [number, number, number];
  bgRgb: [number, number, number];
  floorRgb: [number, number, number];
  gridMajor: [number, number, number, number];
  gridMinor: [number, number, number, number];
}

// ============================================================================
// Shaders
// ============================================================================

const BOX_VS = `#version 300 es
precision highp float;

// Per-vertex template attributes for exact non-stretched rounded beveled 3D prism
layout(location = 0) in vec2 a_sign;   // (-1|+1, -1|+1) corner quadrant
layout(location = 1) in vec2 a_arc;    // unit quarter-circle dir for corner
layout(location = 2) in float a_ring;  // 0=front-inner, 1=front-outer, 2=back-outer, 3=back-inner
layout(location = 3) in vec3 a_norm;   // smooth 3D outward surface normal

uniform mat4 u_mvp;
uniform vec4 u_rect;      // cx, cy, halfW, halfH
uniform vec4 u_geom;      // zFront, thickness, radius, bevel

out vec3 v_worldPos;
out vec3 v_normal;
out float v_isFront;
out float v_depthFrac;    // 0 at front, 1 at back

void main() {
  float cx = u_rect.x;
  float cy = u_rect.y;
  float hw = max(2.0, u_rect.z);
  float hh = max(2.0, u_rect.w);

  float zFront = u_geom.x;
  float thick = max(2.0, u_geom.y);
  float r = clamp(u_geom.z, 1.0, min(hw, hh));
  float b = clamp(u_geom.w, 0.5, min(r * 0.72, thick * 0.38));

  float innerX = max(0.0, hw - r);
  float innerY = max(0.0, hh - r);

  float radInset = (a_ring < 0.5 || a_ring > 2.5) ? b : 0.0;
  float curR = max(0.0, r - radInset);

  float px = cx + a_sign.x * innerX + a_arc.x * curR;
  float py = cy + a_sign.y * innerY + a_arc.y * curR;

  float zOff = 0.0;
  if (a_ring < 0.5) {
    zOff = 0.0;
  } else if (a_ring < 1.5) {
    zOff = b;
  } else if (a_ring < 2.5) {
    zOff = max(b, thick - b * 0.6);
  } else {
    zOff = thick;
  }
  float pz = zFront - zOff;

  v_worldPos = vec3(px, py, pz);
  v_normal = normalize(a_norm);
  v_isFront = step(a_ring, 0.5);
  v_depthFrac = clamp(zOff / thick, 0.0, 1.0);

  gl_Position = u_mvp * vec4(px, py, pz, 1.0);
}
`;

const BOX_FS = `#version 300 es
precision highp float;

in vec3 v_worldPos;
in vec3 v_normal;
in float v_isFront;
in float v_depthFrac;

uniform vec3 u_camPos;
uniform vec4 u_colorFront;
uniform vec4 u_colorSide;
uniform vec3 u_emissive;
uniform float u_shininess;
uniform vec3 u_accent;
uniform float u_isLight;
uniform float u_opacity;

out vec4 fragColor;

void main() {
  vec3 N = normalize(v_normal);
  vec3 V = normalize(u_camPos - v_worldPos);

  // Studio 3-point lighting: warm-neutral overhead key + cool side fill + subtle accent rim
  vec3 L1 = normalize(vec3(-0.34, 0.68, 0.65));
  vec3 L2 = normalize(vec3(0.62, -0.25, 0.74));
  vec3 L3 = normalize(vec3(0.0, -0.7, 0.45));

  float ndl1 = max(dot(N, L1), 0.0);
  float ndl2 = max(dot(N, L2), 0.0);
  float ndl3 = max(dot(N, L3), 0.0);

  vec3 H1 = normalize(L1 + V);
  vec3 H2 = normalize(L2 + V);
  float spec1 = pow(max(dot(N, H1), 0.0), u_shininess);
  float spec2 = pow(max(dot(N, H2), 0.0), u_shininess * 0.6) * 0.4;

  // Fresnel rim light highlights 3D chamfered edges cleanly
  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);

  // Distinguish front surface vs extruded side walls clearly
  float frontMix = smoothstep(0.62, 0.94, abs(N.z));
  vec4 baseCol = mix(u_colorSide, u_colorFront, frontMix);

  // Darken deeper back edge of side walls for unmistakable 3D volume gradient
  float depthShade = mix(1.0, u_isLight > 0.5 ? 0.84 : 0.66, v_depthFrac * (1.0 - frontMix * 0.7));

  float ambient = u_isLight > 0.5 ? 0.64 : 0.42;
  vec3 lit = baseCol.rgb * depthShade * (
    ambient +
    ndl1 * (u_isLight > 0.5 ? 0.44 : 0.66) +
    ndl2 * (u_isLight > 0.5 ? 0.14 : 0.24) +
    ndl3 * 0.1
  );

  // Specular highlights strongest on beveled 45° rims & glossy surfaces
  float specBoost = mix(1.25, 0.35, frontMix);
  lit += vec3(1.0, 0.99, 0.98) * (spec1 * 0.42 + spec2 * 0.22) * specBoost;

  // Subtle accent rim bounce along side edges
  lit += mix(vec3(0.82, 0.88, 1.0), u_accent, 0.55) * fresnel * (u_isLight > 0.5 ? 0.18 : 0.28);
  lit += u_emissive * (1.0 - v_depthFrac * 0.35);

  float alpha = baseCol.a * u_opacity;
  fragColor = vec4(lit * alpha, alpha);
}
`;

const SHADOW_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_quad; // -1..+1

uniform mat4 u_mvp;
uniform vec4 u_rect;    // cx, cy, halfW, halfH
uniform vec4 u_params;  // zPlane, radius, blur, spread

out vec2 v_local;
out vec2 v_half;
out float v_radius;
out float v_blur;

void main() {
  float blur = max(4.0, u_params.z);
  float spread = u_params.w;
  float pad = blur * 2.2 + max(0.0, spread);
  vec2 halfSize = vec2(u_rect.z + spread, u_rect.w + spread);
  vec2 local = a_quad * (halfSize + pad);
  vec3 wp = vec3(u_rect.x + local.x, u_rect.y + local.y, u_params.x);
  v_local = local;
  v_half = max(vec2(1.0), halfSize);
  v_radius = clamp(u_params.y, 1.0, min(v_half.x, v_half.y));
  v_blur = blur;
  gl_Position = u_mvp * vec4(wp, 1.0);
}
`;

const SHADOW_FS = `#version 300 es
precision highp float;

in vec2 v_local;
in vec2 v_half;
in float v_radius;
in float v_blur;

uniform vec4 u_color;
uniform float u_opacity;

out vec4 fragColor;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  float d = sdRoundBox(v_local, v_half, v_radius);
  float a = 1.0 - smoothstep(-v_blur * 0.35, v_blur * 1.45, d);
  a = a * a * u_color.a * u_opacity;
  if (a < 0.002) discard;
  fragColor = vec4(u_color.rgb * a, a);
}
`;

const FLOOR_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_quad; // -1..+1

uniform mat4 u_mvp;
uniform float u_floorY;
uniform vec2 u_extent; // halfWidth, halfDepth

out vec3 v_worldPos;

void main() {
  vec3 wp = vec3(a_quad.x * u_extent.x, u_floorY, a_quad.y * u_extent.y - 120.0);
  v_worldPos = wp;
  gl_Position = u_mvp * vec4(wp, 1.0);
}
`;

const FLOOR_FS = `#version 300 es
precision highp float;

in vec3 v_worldPos;

uniform vec3 u_floorColor;
uniform vec4 u_gridMajor;
uniform vec4 u_gridMinor;
uniform vec3 u_accent;
uniform float u_isLight;
uniform float u_opacity;

out vec4 fragColor;

float gridLine(vec2 coord, float stepSize, float width) {
  vec2 g = abs(fract(coord / stepSize - 0.5) - 0.5) / max(fwidth(coord / stepSize), vec2(0.0001));
  float line = min(g.x, g.y);
  return 1.0 - clamp(line / width, 0.0, 1.0);
}

void main() {
  vec2 p = v_worldPos.xz;
  float dist = length(p * vec2(0.75, 0.85));
  float fade = 1.0 - smoothstep(260.0, 1080.0, dist);
  if (fade <= 0.002) discard;

  float major = gridLine(p, 140.0, 1.35);
  float minor = gridLine(p, 35.0, 1.0);

  // Soft studio reflection glow & grounded shadow right underneath the floating UI
  float centerDist = length(vec2(p.x * 0.72, (p.y + 40.0) * 1.15));
  float accentGlow = exp(-centerDist * centerDist / 165000.0);
  float shadowPool = exp(-centerDist * centerDist / 120000.0);

  vec3 col = u_floorColor;
  col = mix(col, u_gridMinor.rgb, minor * u_gridMinor.a);
  col = mix(col, u_gridMajor.rgb, major * u_gridMajor.a);
  col += u_accent * accentGlow * (u_isLight > 0.5 ? 0.14 : 0.22);
  col *= mix(1.0, u_isLight > 0.5 ? 0.84 : 0.42, shadowPool * 0.55);

  float alpha = fade * (u_isLight > 0.5 ? 0.88 : 0.92) * u_opacity;
  fragColor = vec4(col * alpha, alpha);
}
`;

// ============================================================================
// Matrix Math (Exact Match to Chromium CSS `perspective: P`)
// ============================================================================

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function mat4Translate(x: number, y: number, z: number): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
  m[12] = x; m[13] = y; m[14] = z;
  return m;
}

function mat4RotateX(rad: number): Float32Array {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = new Float32Array(16);
  m[0] = 1; m[15] = 1;
  m[5] = c; m[6] = s;
  m[9] = -s; m[10] = c;
  return m;
}

function mat4RotateY(rad: number): Float32Array {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = new Float32Array(16);
  m[5] = 1; m[15] = 1;
  m[0] = c; m[2] = -s;
  m[8] = s; m[10] = c;
  return m;
}

/**
 * Exact WebGL projection matrix matching CSS `perspective: P` on a W x H viewport
 * with `perspective-origin: calc(50% + panX) calc(50% + panY)` (+panY is CSS down).
 */
function buildCssMatchedMvp(
  width: number,
  height: number,
  cam: SpatialCameraState
): { mvp: Float32Array; camPos: [number, number, number] } {
  const P = cam.perspective;
  const near = 40;
  const far = 4200;

  const proj = new Float32Array(16);
  proj[0] = (2 * P) / Math.max(1, width);
  proj[5] = (2 * P) / Math.max(1, height);
  // Shift vanishing point to match CSS perspective-origin offset
  proj[8] = (-2 * cam.panX) / Math.max(1, width);
  proj[9] = (2 * cam.panY) / Math.max(1, height);
  proj[10] = -(far + near) / (far - near);
  proj[11] = -1;
  proj[14] = (-2 * far * near) / (far - near);

  // Camera sits at (panX, -panY, P) relative to viewport center; world shifted by (-panX, +panY, camZ - P)
  const deg = Math.PI / 180;
  const toCam = mat4Translate(-cam.panX, cam.panY, cam.camZ - P);
  // CSS rotateX(+pitch) tilts +Y(down) -> +Z, which in WebGL (+Y up) is Rx(-pitch)
  const rx = mat4RotateX(-cam.pitchDeg * deg);
  const ry = mat4RotateY(cam.yawDeg * deg);
  const modelView = mat4Mul(toCam, mat4Mul(rx, ry));
  const mvp = mat4Mul(proj, modelView);

  // Approximate camera world position for specular & Fresnel shading
  const camPos: [number, number, number] = [
    -Math.sin(cam.yawDeg * deg) * P,
    Math.sin(cam.pitchDeg * deg) * P,
    P - cam.camZ,
  ];
  return { mvp, camPos };
}

// ============================================================================
// Procedural Rounded-Bevel 3D Prism Template Geometry
// ============================================================================

interface RingVertex {
  sx: number;
  sy: number;
  ax: number;
  ay: number;
}

function buildRoundedBevelBoxGeometry(cornerSegs = 6): {
  vertices: Float32Array;
  indices: Uint16Array;
} {
  // Build closed perimeter points around the 4 rounded corners in CCW order (+X right, +Y up)
  const corners: { sx: number; sy: number; a0: number; a1: number }[] = [
    { sx: 1, sy: 1, a0: 0, a1: Math.PI * 0.5 },
    { sx: -1, sy: 1, a0: Math.PI * 0.5, a1: Math.PI },
    { sx: -1, sy: -1, a0: Math.PI, a1: Math.PI * 1.5 },
    { sx: 1, sy: -1, a0: Math.PI * 1.5, a1: Math.PI * 2 },
  ];

  const perim: RingVertex[] = [];
  for (const c of corners) {
    for (let i = 0; i <= cornerSegs; i++) {
      const t = i / cornerSegs;
      const ang = c.a0 + (c.a1 - c.a0) * t;
      perim.push({
        sx: c.sx,
        sy: c.sy,
        ax: Math.cos(ang),
        ay: Math.sin(ang),
      });
    }
  }
  const N = perim.length;

  // Vertex stride: [sx, sy, ax, ay, ring, nx, ny, nz] = 8 floats
  const verts: number[] = [];
  const idxs: number[] = [];

  const pushVert = (
    sx: number,
    sy: number,
    ax: number,
    ay: number,
    ring: number,
    nx: number,
    ny: number,
    nz: number
  ): number => {
    const idx = verts.length / 8;
    verts.push(sx, sy, ax, ay, ring, nx, ny, nz);
    return idx;
  };

  // 1. Front flat cap (fan from center (0, 0) -> ring 0)
  const frontCenter = pushVert(0, 0, 0, 0, 0, 0, 0, 1);
  const frontCapStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 0, 0, 0, 1);
  }
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    idxs.push(frontCenter, frontCapStart + i, frontCapStart + next);
  }

  // 2. Front 45° chamfer bevel strip (ring 0 -> ring 1, smooth angled normals!)
  const bevelAStart = verts.length / 8;
  const invSqrt2 = Math.SQRT1_2;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 0, p.ax * invSqrt2, p.ay * invSqrt2, invSqrt2);
  }
  const bevelBStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 1, p.ax * invSqrt2, p.ay * invSqrt2, invSqrt2);
  }
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    const a0 = bevelAStart + i;
    const a1 = bevelAStart + next;
    const b0 = bevelBStart + i;
    const b1 = bevelBStart + next;
    idxs.push(a0, b0, b1, a0, b1, a1);
  }

  // 3. Solid 3D Extruded Side Walls (ring 1 -> ring 2, pure radial outward normals!)
  const sideAStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 1, p.ax, p.ay, 0);
  }
  const sideBStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 2, p.ax, p.ay, 0);
  }
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    const a0 = sideAStart + i;
    const a1 = sideAStart + next;
    const b0 = sideBStart + i;
    const b1 = sideBStart + next;
    idxs.push(a0, b0, b1, a0, b1, a1);
  }

  // 4. Back Chamfer Bevel (ring 2 -> ring 3)
  const backBevAStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 2, p.ax * invSqrt2, p.ay * invSqrt2, -invSqrt2);
  }
  const backBevBStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 3, p.ax * invSqrt2, p.ay * invSqrt2, -invSqrt2);
  }
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    const a0 = backBevAStart + i;
    const a1 = backBevAStart + next;
    const b0 = backBevBStart + i;
    const b1 = backBevBStart + next;
    idxs.push(a0, b0, b1, a0, b1, a1);
  }

  // 5. Back flat cap (CW winding facing -Z)
  const backCenter = pushVert(0, 0, 0, 0, 3, 0, 0, -1);
  const backCapStart = verts.length / 8;
  for (let i = 0; i < N; i++) {
    const p = perim[i];
    pushVert(p.sx, p.sy, p.ax, p.ay, 3, 0, 0, -1);
  }
  for (let i = 0; i < N; i++) {
    const next = (i + 1) % N;
    idxs.push(backCenter, backCapStart + next, backCapStart + i);
  }

  return {
    vertices: new Float32Array(verts),
    indices: new Uint16Array(idxs),
  };
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// ============================================================================
// WebGL2 Renderer Class
// ============================================================================

export class SpatialWebGLRenderer {
  private gl: WebGL2RenderingContext;
  private boxProg: WebGLProgram;
  private shadowProg: WebGLProgram;
  private floorProg: WebGLProgram;

  private boxVao: WebGLVertexArrayObject;
  private boxIndexCount: number;
  private quadVao: WebGLVertexArrayObject;

  private boxLoc: Record<string, WebGLUniformLocation | null>;
  private shadowLoc: Record<string, WebGLUniformLocation | null>;
  private floorLoc: Record<string, WebGLUniformLocation | null>;

  private disposed = false;

  private constructor(
    gl: WebGL2RenderingContext,
    boxProg: WebGLProgram,
    shadowProg: WebGLProgram,
    floorProg: WebGLProgram
  ) {
    this.gl = gl;
    this.boxProg = boxProg;
    this.shadowProg = shadowProg;
    this.floorProg = floorProg;

    // 1. Rounded-Bevel 3D Prism VAO
    const geom = buildRoundedBevelBoxGeometry(6);
    this.boxIndexCount = geom.indices.length;
    const boxVao = gl.createVertexArray()!;
    gl.bindVertexArray(boxVao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, geom.vertices, gl.STATIC_DRAW);
    const ibo = gl.createBuffer()!;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geom.indices, gl.STATIC_DRAW);

    const stride = 8 * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 16);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 3, gl.FLOAT, false, stride, 20);
    this.boxVao = boxVao;

    // 2. Unit Quad VAO for Floor Grid & SDF Shadows
    const quadVao = gl.createVertexArray()!;
    gl.bindVertexArray(quadVao);
    const qbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, qbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, -1, 1, 1, -1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.quadVao = quadVao;
    gl.bindVertexArray(null);

    this.boxLoc = {
      u_mvp: gl.getUniformLocation(boxProg, "u_mvp"),
      u_rect: gl.getUniformLocation(boxProg, "u_rect"),
      u_geom: gl.getUniformLocation(boxProg, "u_geom"),
      u_camPos: gl.getUniformLocation(boxProg, "u_camPos"),
      u_colorFront: gl.getUniformLocation(boxProg, "u_colorFront"),
      u_colorSide: gl.getUniformLocation(boxProg, "u_colorSide"),
      u_emissive: gl.getUniformLocation(boxProg, "u_emissive"),
      u_shininess: gl.getUniformLocation(boxProg, "u_shininess"),
      u_accent: gl.getUniformLocation(boxProg, "u_accent"),
      u_isLight: gl.getUniformLocation(boxProg, "u_isLight"),
      u_opacity: gl.getUniformLocation(boxProg, "u_opacity"),
    };

    this.shadowLoc = {
      u_mvp: gl.getUniformLocation(shadowProg, "u_mvp"),
      u_rect: gl.getUniformLocation(shadowProg, "u_rect"),
      u_params: gl.getUniformLocation(shadowProg, "u_params"),
      u_color: gl.getUniformLocation(shadowProg, "u_color"),
      u_opacity: gl.getUniformLocation(shadowProg, "u_opacity"),
    };

    this.floorLoc = {
      u_mvp: gl.getUniformLocation(floorProg, "u_mvp"),
      u_floorY: gl.getUniformLocation(floorProg, "u_floorY"),
      u_extent: gl.getUniformLocation(floorProg, "u_extent"),
      u_floorColor: gl.getUniformLocation(floorProg, "u_floorColor"),
      u_gridMajor: gl.getUniformLocation(floorProg, "u_gridMajor"),
      u_gridMinor: gl.getUniformLocation(floorProg, "u_gridMinor"),
      u_accent: gl.getUniformLocation(floorProg, "u_accent"),
      u_isLight: gl.getUniformLocation(floorProg, "u_isLight"),
      u_opacity: gl.getUniformLocation(floorProg, "u_opacity"),
    };
  }

  static create(canvas: HTMLCanvasElement): SpatialWebGLRenderer | null {
    const gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      depth: true,
      powerPreference: "high-performance",
    });
    if (!gl) return null;
    const boxProg = createProgram(gl, BOX_VS, BOX_FS);
    const shadowProg = createProgram(gl, SHADOW_VS, SHADOW_FS);
    const floorProg = createProgram(gl, FLOOR_VS, FLOOR_FS);
    if (!boxProg || !shadowProg || !floorProg) return null;
    return new SpatialWebGLRenderer(gl, boxProg, shadowProg, floorProg);
  }

  render(
    cssWidth: number,
    cssHeight: number,
    dpr: number,
    cam: SpatialCameraState,
    palette: SpatialThemePalette,
    meshes: readonly SpatialMeshItem[]
  ): void {
    if (this.disposed || cssWidth < 10 || cssHeight < 10) return;
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    const pxW = Math.max(1, Math.round(cssWidth * dpr));
    const pxH = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }

    gl.viewport(0, 0, pxW, pxH);
    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const { mvp, camPos } = buildCssMatchedMvp(cssWidth, cssHeight, cam);

    // 1. Minimalist 3D Perspective Spatial Floor Grid (clean reference plane)
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);

    gl.useProgram(this.floorProg);
    gl.bindVertexArray(this.quadVao);
    gl.uniformMatrix4fv(this.floorLoc.u_mvp, false, mvp);
    gl.uniform1f(this.floorLoc.u_floorY, -(cssHeight * 0.5 + 88));
    gl.uniform2f(this.floorLoc.u_extent, 1600, 1400);
    gl.uniform3fv(this.floorLoc.u_floorColor, palette.floorRgb);
    gl.uniform4fv(this.floorLoc.u_gridMajor, palette.gridMajor);
    gl.uniform4fv(this.floorLoc.u_gridMinor, palette.gridMinor);
    gl.uniform3fv(this.floorLoc.u_accent, palette.accentRgb);
    gl.uniform1f(this.floorLoc.u_isLight, palette.isLight ? 1.0 : 0.0);
    gl.uniform1f(this.floorLoc.u_opacity, cam.opacity);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // Sort meshes back-to-front by zFront so transparent/backplate layers & shadows composite cleanly
    const ordered = [...meshes].sort((a, b) => a.zFront - b.zFront);

    // Light shift direction for projected 3D shadows on backplanes (overhead-left key light)
    const lightShiftX = 0.24;
    const lightShiftY = -0.34;

    // 2. Render Backplate Monoliths first (zFront < -10), then their cast shadows, then foreground 3D solids
    const drawMesh = (m: SpatialMeshItem) => {
      gl.useProgram(this.boxProg);
      gl.bindVertexArray(this.boxVao);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);

      gl.uniformMatrix4fv(this.boxLoc.u_mvp, false, mvp);
      gl.uniform4f(this.boxLoc.u_rect, m.cx, m.cy, m.halfW, m.halfH);
      gl.uniform4f(this.boxLoc.u_geom, m.zFront, m.thickness, m.radius, m.bevel);
      gl.uniform3f(this.boxLoc.u_camPos, camPos[0], camPos[1], camPos[2]);
      gl.uniform4fv(this.boxLoc.u_colorFront, m.colorFront);
      gl.uniform4fv(this.boxLoc.u_colorSide, m.colorSide);
      gl.uniform3fv(this.boxLoc.u_emissive, m.emissive);
      gl.uniform1f(this.boxLoc.u_shininess, m.shininess);
      gl.uniform3fv(this.boxLoc.u_accent, palette.accentRgb);
      gl.uniform1f(this.boxLoc.u_isLight, palette.isLight ? 1.0 : 0.0);
      gl.uniform1f(this.boxLoc.u_opacity, cam.opacity);
      gl.drawElements(gl.TRIANGLES, this.boxIndexCount, gl.UNSIGNED_SHORT, 0);
    };

    const drawShadow = (m: SpatialMeshItem) => {
      if (m.shadowPlaneZ === undefined) return;
      const dz = Math.max(4, m.zFront - m.thickness - m.shadowPlaneZ);
      const sx = m.cx + dz * lightShiftX;
      const sy = m.cy + dz * lightShiftY;
      const blur = Math.min(44, 8 + dz * 0.48);
      const col = m.shadowColor ?? (palette.isLight ? [0.06, 0.09, 0.17, 0.24] : [0, 0, 0, 0.62]);

      gl.useProgram(this.shadowProg);
      gl.bindVertexArray(this.quadVao);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.CULL_FACE);

      gl.uniformMatrix4fv(this.shadowLoc.u_mvp, false, mvp);
      gl.uniform4f(this.shadowLoc.u_rect, sx, sy, m.halfW, m.halfH);
      gl.uniform4f(this.shadowLoc.u_params, m.shadowPlaneZ + 0.6, m.radius, blur, -2);
      gl.uniform4f(this.shadowLoc.u_color, col[0], col[1], col[2], col[3]);
      gl.uniform1f(this.shadowLoc.u_opacity, cam.opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };

    // Render strictly back-to-front so EVERY layer casts real SDF shadows onto
    // the exact receiving 3D solid surface directly behind it (backplates -> bubbles/cards
    // -> headers/composer -> tools/send cylinder/active navrail keycap!).
    for (const m of ordered) {
      drawShadow(m);
      drawMesh(m);
    }

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    gl.deleteProgram(this.boxProg);
    gl.deleteProgram(this.shadowProg);
    gl.deleteProgram(this.floorProg);
    gl.deleteVertexArray(this.boxVao);
    gl.deleteVertexArray(this.quadVao);
  }
}
