import type { Flake } from "./snowAir";
import { crystals } from "./snowMaterial";
import type { Grain } from "./snowBank";

const TAU = Math.PI * 2;
const VARIANTS = 12;

// Photograph-like flakes subtend very few pixels. Integrate a loose cluster
// of translucent crystals through sharp and defocused point spread functions
// once, then vary the projection as each aggregate turns during the fall.
function flakeStamp(variant: number, blur: boolean, light: boolean) {
  const size = 20;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const c = canvas.getContext("2d")!;
  const pixels = c.createImageData(size, size);
  const alpha = new Float32Array(size * size);
  let seed = 341 + variant * 479;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let n = 0; n < 9; n++) {
    const angle = random() * TAU;
    const dist = n === 0 ? 0 : 1.5 + random() * 4;
    const cx = size * 0.5 + Math.cos(angle) * dist;
    const cy = size * 0.5 + Math.sin(angle) * dist * 0.77;
    const sigma = n === 0 ? 2.3 : 0.45 + 1.15 * random();
    const variance = sigma * sigma + (blur ? 10 : 1);
    const strength = ((n === 0 ? 2.6 : 1.75) * sigma * sigma) / variance;
    for (let i = 0; i < alpha.length; i++) {
      const dx = (i % size) + 0.5 - cx,
        dy = Math.floor(i / size) + 0.5 - cy;
      alpha[i] += strength * Math.exp((-0.5 * (dx * dx + dy * dy)) / variance);
    }
  }
  for (let i = 0; i < alpha.length; i++) {
    const d = i * 4;
    const tint = light ? Math.min(1, alpha[i] * 0.32) : 1;
    pixels.data[d] = light ? 96 + 108 * tint : 241;
    pixels.data[d + 1] = light ? 118 + 96 * tint : 247;
    pixels.data[d + 2] = light ? 141 + 85 * tint : 253;
    pixels.data[d + 3] = 255 * (1 - Math.exp(-alpha[i]));
  }
  c.putImageData(pixels, 0, 0);
  return canvas;
}

export class SnowOptics {
  private stamps = new Map<number, HTMLCanvasElement>();
  private ball = document.createElement("canvas");
  private ballPixels?: ImageData;

  flakes(c: CanvasRenderingContext2D, air: Flake[], light: boolean, dpi: number) {
    c.save();
    for (const g of air) {
      const clump = g.cohesion ?? 0;
      const depth = (g.distance ?? 0.5) * (1 - clump) + 0.38 * clump;
      const near = Math.max(0, 1 - depth / 0.26);
      const blur = near > 0.14 || depth > 0.78;
      const tilt = g.tilt ?? 0;
      const phase = g.angle ?? g.phase;
      const key = Math.floor((g.phase * VARIANTS) / TAU) + (blur ? VARIANTS : 0) + (light ? 2 * VARIANTS : 0);
      let stamp = this.stamps.get(key);
      if (!stamp) {
        stamp = flakeStamp(key % VARIANTS, blur, light);
        this.stamps.set(key, stamp);
      }

      const width = (1.22 + g.r * (2.5 - depth + 1.5 * clump * clump)) * (1 + 1.2 * near);
      const height = width * (0.58 + 0.42 * Math.abs(tilt));
      const ax = Math.cos(phase) * dpi,
        ay = Math.sin(phase) * dpi;
      // Stretch the projected footprint along its path during one exposure.
      const scale = 0.004 / Math.max(1, width * Math.sqrt(g.vx * g.vx + g.vy * g.vy));
      const xx = 1 + scale * g.vx * g.vx,
        yy = 1 + scale * g.vy * g.vy,
        xy = scale * g.vx * g.vy;
      c.setTransform(
        xx * ax + xy * ay,
        xy * ax + yy * ay,
        xy * ax - xx * ay,
        yy * ax - xy * ay,
        g.x * dpi,
        g.y * dpi,
      );
      const opacity =
        0.92 * clump + (1 - clump) * (0.85 - 0.47 * depth - 0.31 * near) * (0.79 + 0.21 * Math.abs(tilt));
      c.globalAlpha = light ? Math.min(1, opacity * 1.36) : opacity;
      c.drawImage(stamp, -width * 0.5, -height * 0.5, width, height);
    }
    c.restore();
  }

  // The moving ball has a granular silhouette. Its material rotates while
  // the key light stays fixed above and to the left of the workspace.
  scoop(
    c: CanvasRenderingContext2D,
    ball: { x: number; y: number; r: number; grains: Grain[]; angle?: number },
  ) {
    const { fine, relief } = crystals();
    const { x, y, r, grains, angle = 0 } = ball;
    const size = Math.ceil((r + 2) * 4);
    if (this.ball.width !== size || !this.ballPixels) {
      this.ball.width = this.ball.height = size;
      this.ballPixels = new ImageData(size, size);
    }
    const p = this.ballPixels.data;
    const cos = Math.cos(angle),
      sin = Math.sin(angle);
    const seed = grains.length * 3;
    for (let i = 0; i < size * size; i++) {
      const dx = ((i % size) + 0.5 - size * 0.5) / 2,
        dy = (Math.floor(i / size) + 0.5 - size * 0.5) / 2;
      const ix = (63 + seed + Math.round(2 * (dx * cos + dy * sin))) & 255;
      const iy = (78 + seed + Math.round(2 * (dy * cos - dx * sin))) & 255;
      const pos = iy * 256 + ix;
      const crystal = fine[pos],
        clump = relief[pos];
      const rr = Math.max(1, r + 0.91 * clump + 0.29 * crystal);
      const d = Math.sqrt(dx * dx + dy * dy);
      const nz = Math.sqrt(Math.max(0, 1 - (d / rr) ** 2));
      const key = Math.max(0, 0.52 * nz - (0.47 * dx + 0.71 * dy) / rr);
      const shadow = 1 - 0.68 * key - 0.32 * nz;
      const texture = 16 * crystal + 22 * clump;
      p[i * 4] = 251 - 102 * shadow + texture;
      p[i * 4 + 1] = 253 - 74 * shadow + texture;
      p[i * 4 + 2] = 255 - 44 * shadow + texture * 0.84;
      p[i * 4 + 3] = 255 * (0.5 + 2 * (rr - d));
    }
    this.ball.getContext("2d")!.putImageData(this.ballPixels, 0, 0);
    c.drawImage(this.ball, x - size * 0.25, y - size * 0.25, size * 0.5, size * 0.5);
  }
}
