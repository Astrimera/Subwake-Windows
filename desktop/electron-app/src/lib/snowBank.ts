// A grain has one owner: the air, a ledge, a held scoop or a flying ball.
// Air coordinates are viewport pixels (+y down). On a ledge the *same* grain
// sleeps at a local x and height above the edge (+y up). r² measures mass.
// Compression expels air from the packing without removing any of that mass.
export type Grain = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  halfHeight?: number;
  distance?: number;
  phase: number;
  loose: boolean;
};

export const MAX_RADIUS = 3.2;
export type SnowClearance = { left: number; right: number; depth: number };
const BIN = 8;
const byHeight = (a: Grain, b: Grain) => a.y - b.y;

export class SnowBank {
  private bins: Grain[][];
  private stress: Float32Array;
  private clearance: SnowClearance[] = [];
  revision = 0;
  count = 0;

  constructor(
    public width: number,
    public maxDepth: number,
  ) {
    this.bins = this.emptyBins();
    this.stress = new Float32Array(this.bins.length);
  }

  private emptyBins() {
    return Array.from({ length: Math.ceil(this.width / BIN) + 1 }, (): Grain[] => []);
  }

  *grains() {
    for (const bin of this.bins) yield* bin;
  }

  // Occupied space at the bottom of the window constrains deposition and
  // runoff, not just the drawing. Ease the transition into the free space.
  capacity(x: number, limit = this.maxDepth) {
    for (const c of this.clearance) {
      const gap = Math.max(0, c.left - x, x - c.right);
      limit = Math.min(limit, c.depth + gap * 0.39);
    }
    return limit;
  }

  setClearance(next: SnowClearance[]) {
    if (this.clearance === next) return [];
    this.clearance = next;
    if (!next.length || !this.count) return [];
    const { taken, falling } = this.take(0, this.width, (x) => this.capacity(x));
    return taken.concat(falling);
  }

  // Integrate momentum only when an impact can't be supported. A series
  // of small loads on the same lip can fracture it just like a single gust.
  overload(x: number, g: Grain) {
    const depth = this.capacity(x);
    if (depth < 9 || g.vy < 22) return;
    const impulse = g.r * g.r * (g.vy + 1.6 * Math.abs(g.vx));
    const span = depth * 1.35;
    const first = Math.max(0, Math.floor((x - span) / BIN));
    const last = Math.min(this.stress.length - 1, Math.floor((x + span) / BIN));
    const threshold = depth * depth * 18;
    let peak = 0;
    for (let i = first; i <= last; i++) {
      const d = (x - (i + 0.5) * BIN) / span;
      this.stress[i] += impulse * Math.max(0, 1 - d * d);
      peak = Math.max(peak, this.stress[i]);
    }
    if (peak < threshold) return;
    this.stress.fill(0, first, last + 1);
    return peak / threshold;
  }

  // Contact between two vertically flattened grains. Only consider lower
  // centres when re-seating a compressed layer. r=0 samples the snow surface.
  support(x: number, r = 0, h = r, below = Infinity): number {
    let y = h;
    const first = Math.max(0, Math.floor((x - r - MAX_RADIUS) / BIN));
    const last = Math.min(this.bins.length - 1, Math.floor((x + r + MAX_RADIUS) / BIN));
    for (let i = first; i <= last; i++) {
      for (const other of this.bins[i]) {
        const vertical = h + (other.halfHeight ?? other.r);
        if (other.y >= below || other.y + vertical <= y) continue;
        const dx = (x - other.x) / (r + other.r);
        if (Math.abs(dx) < 1) y = Math.max(y, other.y + vertical * Math.sqrt(1 - dx * dx));
      }
    }
    return y;
  }

  // Find nearby space for runoff. Prefer the direction of the incoming
  // velocity on ties. The grain must still travel there and collide again.
  runoff(grain: Grain, limit: number) {
    const { x, r, vx } = grain;
    const h = grain.halfHeight ?? r;
    const sign = vx < 0 ? -1 : 1;
    for (let d = r; d <= 2 * this.maxDepth; d += r) {
      const a = x + d * sign,
        b = x - d * sign;
      if (a >= 0 && a <= this.width && this.support(a, r, h) + h <= this.capacity(a, limit)) return a;
      if (b >= 0 && b <= this.width && this.support(b, r, h) + h <= this.capacity(b, limit)) return b;
    }
  }

  // Settle into a nearby pocket. A shallow slope holds the flake by static
  // friction. Limit travel so a full patch can't fill a distant hole.
  settle(grain: Grain, x: number, limit = this.maxDepth) {
    if (!(x >= 0 && x <= this.width && grain.r > 0 && grain.r <= MAX_RADIUS)) return false;
    const r = grain.r,
      h = grain.halfHeight ?? r;
    let y = this.support(x, r, h);
    const step = r * 0.48;
    for (let i = 0; i < 6 && y > h + 0.01; i++) {
      const left = x >= step ? this.support(x - step, r, h) : Infinity;
      const right = x + step <= this.width ? this.support(x + step, r, h) : Infinity;
      if (Math.min(left, right) >= y - step * 0.18) break;
      x += left < right || (left === right && grain.vx < 0) ? -step : step;
      y = Math.min(left, right);
    }
    if (y + h > this.capacity(x, limit)) return false;
    grain.vx = grain.vy = 0;
    grain.x = x;
    grain.y = y;
    this.bins[Math.floor(x / BIN)].push(grain);
    this.count++;
    this.revision++;
    return true;
  }

  private remove(left: number, right: number, out: Grain[], below?: Grain, cut?: (x: number) => number) {
    const first = Math.max(0, Math.floor(left / BIN));
    const last = Math.min(this.bins.length - 1, Math.floor(right / BIN));
    for (let i = first; i <= last; i++) {
      const bin = this.bins[i];
      for (let j = bin.length - 1; j >= 0; j--) {
        const grain = bin[j];
        if (grain.x < left || grain.x > right) continue;
        const h = grain.halfHeight ?? grain.r;
        if (cut && grain.y + h <= cut(grain.x)) continue;
        if (below) {
          if (grain.y <= below.y || grain.y === h) continue;
          const dx = (grain.x - below.x) / (grain.r + below.r);
          const dy = (grain.y - below.y) / (h + (below.halfHeight ?? below.r));
          if (dx * dx + dy * dy > 1 + 1e-6) continue;
        }
        out.push(grain);
        bin[j] = bin[bin.length - 1];
        bin.pop();
        this.count--;
      }
    }
  }

  // Follow contacts upwards from removed supports. Only grains directly
  // under the brush are taken. Neighbours resume falling in place.
  take(left: number, right: number, cut?: (x: number) => number) {
    const taken: Grain[] = [],
      falling: Grain[] = [];
    this.remove(left, right, taken, undefined, cut);
    if (taken.length) this.revision++;
    const wakeAbove = (g: Grain) => {
      const reach = g.r + MAX_RADIUS;
      this.remove(g.x - reach, g.x + reach, falling, g);
    };
    for (const g of taken) wakeAbove(g);
    // Each visited grain has already left the bins and can only be queued once.
    for (let i = 0; i < falling.length; i++) wakeAbove(falling[i]);
    return { taken, falling };
  }

  // Snow that has been loaded keeps its denser packing. Stress tapers towards
  // the edge of the footprint. Re-seat the full support chain bottom-up, so
  // an overhanging layer follows its base down or bridges onto a neighbour.
  press(x: number, reach: number, load: number) {
    if (!this.count || reach <= 0 || load <= 0) return;
    const { taken, falling } = this.take(x - reach, x + reach);
    for (const grain of taken.concat(falling).sort(byHeight)) {
      const weight = Math.max(0, 1 - ((x - grain.x) / reach) ** 2);
      const old = grain.halfHeight ?? grain.r;
      const h = old - (old - 0.57 * grain.r) * Math.min(1, load * weight);
      grain.halfHeight = h;
      grain.y = this.support(grain.x, grain.r, h, grain.y);
      this.bins[Math.floor(grain.x / BIN)].push(grain);
      this.count++;
    }
  }

  // Keep the grains, not their coverage fraction. Narrowing a card may shed
  // real excess grains; its caller puts them back into flight.
  resize(width: number, maxDepth: number): Grain[] {
    if ((width === this.width && maxDepth === this.maxDepth) || width <= 0 || maxDepth <= 0) return [];
    const grains = Array.from(this.grains()).sort(byHeight);
    const scale = width / this.width;
    this.width = width;
    this.maxDepth = maxDepth;
    this.bins = this.emptyBins();
    this.stress = new Float32Array(this.bins.length);
    this.count = 0;
    this.revision++;
    const overflow: Grain[] = [];
    for (const grain of grains) {
      grain.x *= scale;
      if (!this.settle(grain, grain.x)) overflow.push(grain);
    }
    return overflow;
  }
}
