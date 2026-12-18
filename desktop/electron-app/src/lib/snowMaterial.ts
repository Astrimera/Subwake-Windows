import type { SnowBank } from "./snowBank";

// The simulation works in CSS pixels. Sample the contact edge twice per
// pixel so a dusting stays visible before there is a continuous snowpack.
export const SAMPLES = 2;
export const MARGIN = 10;
const saturate = (v: number) => Math.max(0, Math.min(1, v));
const TILE = 256;
const MASK = TILE - 1;

// World-locked microstructure, independent of the animation clock. Two
// different scales supply the fine crystals and softer subsurface contrast.
function makeIce() {
  const fine = new Float32Array(TILE * TILE);
  const relief = new Float32Array(TILE * TILE);
  let seed = 2179;
  for (let i = 0; i < fine.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    fine[i] = seed / 2147483648 - 1;
  }
  const lattice = (x: number, y: number) => fine[(x & MASK) + ((y & MASK) << 8)];
  function sample(x: number, y: number, step: number) {
    const i = Math.floor(x / step) * step,
      j = Math.floor(y / step) * step,
      fx = (x - i) / step,
      fy = (y - j) / step;
    return (
      (lattice(i, j) * (1 - fx) + lattice(i + step, j) * fx) * (1 - fy) +
      (lattice(i, j + step) * (1 - fx) + lattice(i + step, j + step) * fx) * fy
    );
  }
  for (let y = 0; y < TILE; y++)
    for (let x = 0; x < TILE; x++) {
      relief[y * TILE + x] =
        0.38 * sample(x, y, 4) + 0.48 * sample(57 + x, 131 + y, 8) + 0.5 * sample(90 + x, 36 + y, 16);
    }
  return { fine, relief };
}
let ice: ReturnType<typeof makeIce> | undefined;
export const crystals = () => (ice ??= makeIce());

// A strip of snow seen slightly from above. Its volume and silhouette come
// only from resting grains. Lighting is evaluated on the resulting relief,
// with no snow drawn in places where the local particle density is zero.
export class SnowRelief {
  readonly width: number;
  readonly height: number;
  readonly baseline: number;
  private mass: Float32Array;
  private moment: Float32Array;
  private packed: Float32Array;
  private contour: Float32Array;
  private sum: Float64Array;
  private ridge: Float32Array;
  private density: Float32Array;
  private overhang: Float32Array;
  private offset: number;
  private light?: boolean;

  constructor(bank: SnowBank, seed = 0) {
    const w = (this.width = Math.ceil((bank.width + MARGIN * 2) * SAMPLES));
    this.baseline = Math.ceil(bank.maxDepth + MARGIN);
    this.height = (this.baseline + MARGIN) * SAMPLES;
    this.mass = new Float32Array(w);
    this.moment = new Float32Array(w);
    this.packed = new Float32Array(w);
    this.contour = new Float32Array(w);
    this.sum = new Float64Array(w + 1);
    this.ridge = new Float32Array(w);
    this.density = new Float32Array(w);
    this.overhang = new Float32Array(w);
    this.offset = seed & MASK;
  }

  private project(bank: SnowBank) {
    const { mass, moment, packed, contour, sum } = this;
    mass.fill(0);
    moment.fill(0);
    packed.fill(0);
    contour.fill(0);
    for (const g of bank.grains()) {
      const x = (MARGIN + g.x) * SAMPLES - 0.5;
      const r = g.r,
        h = g.halfHeight ?? r;
      // A compact kernel whose integral equals the occupied cross section.
      // Fresh powder spreads over a wider patch than compressed snow.
      const reach = Math.min(MARGIN - 0.5, 1 + 1.5 * r + 1.65 * h + 0.21 * g.y);
      const volume = (((15 * Math.PI) / 16) * r * h) / reach;
      const compression = 1 - h / r;
      const front = 1 - 2 * (g.distance ?? 0.5);
      const end = Math.floor(x + reach * SAMPLES);
      for (let i = Math.ceil(x - reach * SAMPLES); i <= end; i++) {
        const dx = (i - x) / SAMPLES;
        const k = 1 - (dx / reach) ** 2;
        const m = volume * k * k;
        mass[i] += m;
        moment[i] += m * front;
        packed[i] += m * compression;
        if (Math.abs(dx) < r) {
          const y = g.y + h * Math.sqrt(1 - (dx / r) ** 2);
          if (y > contour[i]) contour[i] = y;
        }
      }
    }
    for (let i = 0; i < mass.length; i++) sum[i + 1] = sum[i] + contour[i];
  }

  // Reuse the patch. A landing only changes the local relief and shadows.
  paint(bank: SnowBank, light: boolean, rgba: Uint8ClampedArray) {
    this.project(bank);
    const {
      ridge,
      density,
      overhang,
      moment,
      mass,
      sum,
      packed,
      width: w,
      height: rows,
      baseline,
      offset,
    } = this;
    const { fine, relief } = crystals();
    let left = w,
      right = -1;
    for (let i = 0; i < w; i++) {
      const m = mass[i];
      let h = 0,
        lip = 0,
        compact = 0;
      if (m > 0.001) {
        // Blend integrated volume with the local contact envelope. This keeps
        // small empty pockets inside a drift from cutting holes through it.
        const narrow = (sum[Math.min(w, i + 6)] - sum[Math.max(0, i - 5)]) / 11;
        const broad = (sum[Math.min(w, i + 13)] - sum[Math.max(0, i - 12)]) / 25;
        const blend = saturate((m + broad) * 0.065);
        const envelope = narrow * 0.34 + broad * 0.66;
        const volume = 0.73 * envelope + 0.37 * m;
        h = Math.min(bank.maxDepth, 1.64 * m, volume * (0.74 + 0.26 * blend));
        compact = Math.fround(packed[i] / m);
        const grain = (((offset + (i >> 3)) & MASK) << 8) + ((i + offset) & MASK);
        // The near part of the snowpack curls over the edge. Additional
        // front-loaded snow makes that lip heavier, compression pulls it in.
        const broadFace = relief[(((offset + 13) & MASK) << 8) + ((i >> 2) & MASK)];
        const edge = saturate(0.31 + (0.8 * moment[i]) / m + 0.45 * broadFace + 0.48 * relief[grain]);
        lip = Math.fround(
          saturate(h / 11) *
            (0.55 + 3.1 * edge * edge + 0.27 * fine[(grain + TILE) & 65535]) *
            (1 - 0.55 * compact),
        );
        h = Math.fround(Math.max(0, h + (0.24 * fine[grain] + 0.28 * relief[grain]) * saturate(h * 0.58)));
      }
      if (h !== ridge[i] || compact !== density[i] || lip !== overhang[i] || light !== this.light) {
        left = Math.min(i, left);
        right = i;
        ridge[i] = h;
        density[i] = compact;
        overhang[i] = lip;
      }
    }
    this.light = light;
    if (right < left) return;
    const radius = 11 * SAMPLES;
    left = Math.max(0, left - radius);
    right = Math.min(w - 1, right + radius);
    for (let i = left; i <= right; i++) {
      const h = ridge[i];
      const tx = (i + offset) & MASK;
      const at = (d: number) => ridge[Math.max(0, Math.min(w - 1, i + d))];
      const slope = (at(4) - at(-4)) * 0.25;
      const broad = (at(radius) - at(-radius)) / 22;
      const hollow = saturate((at(-radius) + at(radius) - 2 * h) / 16);
      const compact = density[i];
      const lip = overhang[i];
      const sag = (overhang[Math.min(i + 3, w - 1)] - overhang[Math.max(i - 3, 0)]) / 3;
      const thickness = h + lip;
      const occlusion = saturate(h / 5);
      const first = Math.max(0, Math.floor((baseline - h - 1) * SAMPLES));
      const last = Math.min(rows, Math.ceil((baseline + lip + 5) * SAMPLES));
      for (let j = 0; j < rows; j++) {
        const idx = (j * w + i) * 4;
        if (h <= 0.035 || j < first || j >= last) {
          rgba[idx + 3] = 0;
          continue;
        }
        const y = (j + 0.5) / SAMPLES - baseline;
        const ti = (((j + offset + (i >> 3)) & MASK) << 8) + tx;
        const frost = fine[ti],
          clump = relief[ti];
        const fromTop = y + h;
        const aboveEdge = lip - y;
        const opacity = saturate(0.5 + fromTop * SAMPLES) * saturate(0.5 + aboveEdge * SAMPLES);
        if (aboveEdge < 0) {
          const shadow = occlusion * saturate(1 + aboveEdge / (1.6 + Math.min(3.4, h * 0.2 + lip * 0.35)));
          rgba[idx] = light ? 19 : 3;
          rgba[idx + 1] = light ? 34 : 7;
          rgba[idx + 2] = light ? 52 : 15;
          rgba[idx + 3] = shadow * shadow * (light ? 80 : 155);
          continue;
        }
        // A rounded upper face with a short, undercut lip. Differentiate
        // its depth in screen x and y to get the surface normal.
        const v = saturate(fromTop / thickness);
        const t = 1 - v;
        const front = Math.sqrt(Math.max(0.012, 1 - t * t * t * t));
        const curl = saturate((v - 0.62) / 0.38);
        const dz = (1.72 * t * t * t) / front - 0.96 * curl * curl;
        const dx =
          ((1 - v) * slope - v * sag) * dz +
          0.51 * broad * front +
          0.22 * (relief[ti - tx + ((tx + 1) & MASK)] - relief[ti - tx + ((tx - 1) & MASK)]);
        const dy = dz + 0.14 * clump;
        const normal = 1 / Math.sqrt(1 + dx * dx + dy * dy);
        const key = saturate((0.54 * dx + 0.79 * dy + 0.29) * normal);
        const wrap = saturate(0.5 + 0.5 * dy * normal);
        const bright = saturate(0.66 * key + 0.34 * wrap);
        const edge = saturate(aboveEdge / Math.min(4.5, thickness * 0.55));
        const shade = (1 - bright) * 0.68 + 0.2 * hollow + 0.28 * (1 - edge) + 0.21 * compact;
        const sparkle = frost > 0.93 && v < 0.66 ? (frost - 0.93) * 310 : 0;
        const grain = (frost * 11 + clump * 11 + sparkle) * (1 - 0.8 * compact);
        rgba[idx] = 254 - (light ? 144 : 120) * shade + grain;
        rgba[idx + 1] = 255 - (light ? 115 : 101) * shade + grain;
        rgba[idx + 2] = 255 - (light ? 81 : 75) * shade + grain * 0.8;
        rgba[idx + 3] = opacity * saturate(0.42 + h * 0.44) * 255;
      }
    }
    return { left, width: right - left + 1 };
  }
}
