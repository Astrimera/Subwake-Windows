import { MAX_RADIUS, SnowBank, type Grain, type SnowClearance } from "./snowBank";
import { SnowContacts, fly, terminalSpeed, type Flake } from "./snowAir";
import type { SnowAnchor } from "./snowSurfaces";

export type SnowLedge = { x: number; y: number; bank: SnowBank };
type Scoop = { x: number; y: number; vx: number; vy: number; grains: Grain[]; r: number; angle?: number };
type Drag = Scoop & { ledge: SnowLedge; startY: number; distance: number; at: number; lifted: boolean };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
// Integer numbers of physics steps at all three display rates (20, 30, 60).
const DT = 1 / 120;
const FLOOR_DEPTH = 28;

export class SnowPlay {
  width = 1;
  height = 1;
  floor: SnowLedge = { x: 0, y: 1, bank: new SnowBank(1, FLOOR_DEPTH) };
  ledges: SnowLedge[] = [];
  private existing = new WeakMap<Element, SnowLedge>();
  private anchors: SnowAnchor[] = [];
  private clearance: SnowClearance[] = [];
  drag: Drag | null = null;
  balls: Scoop[] = [];
  air: Flake[] = [];
  escaped = 0;
  private contacts = new SnowContacts();
  private breeze = { x: 0, y: -Infinity, speed: 0 };
  private started = false;
  private emission = 0;
  private remainder = 0;
  private time = 0;

  constructor(private random: () => number = Math.random) {}

  private shed(ledge: SnowLedge, grains: Grain[]) {
    for (const g of grains) this.release(g, ledge.x + g.x, ledge.y - g.y, (this.random() - 0.5) * 85, -55);
  }

  resize(width: number, height: number) {
    if (width <= 0 || height <= 0 || (width === this.width && height === this.height)) return;
    this.cancel();
    for (const g of [...this.air, ...this.balls]) {
      g.x *= width / this.width;
      g.y *= height / this.height;
    }
    for (const g of this.air) g.rollTo = undefined;
    this.width = width;
    this.height = this.floor.y = height;
    this.shed(this.floor, this.floor.bank.resize(width, FLOOR_DEPTH));
  }

  place(anchors: SnowAnchor[], clearance: SnowClearance[] = []) {
    this.anchors = anchors;
    this.clearance = clearance;
    this.shed(this.floor, this.floor.bank.setClearance(clearance));
    const next = anchors.map(({ element, x, y, width, maxDepth }) => {
      let ledge = this.existing.get(element);
      if (!ledge) {
        ledge = { x, y, bank: new SnowBank(width, maxDepth) };
        this.existing.set(element, ledge);
      }
      if (
        ledge === this.drag?.ledge &&
        (ledge.x !== x || ledge.y !== y || ledge.bank.width !== width || ledge.bank.maxDepth !== maxDepth)
      )
        this.cancel();
      ledge.x = x;
      ledge.y = y;
      this.shed(ledge, ledge.bank.resize(width, maxDepth));
      return ledge;
    });
    if (this.drag && this.drag.ledge !== this.floor && !next.includes(this.drag.ledge)) this.cancel();
    this.ledges = next.sort((a, b) => a.y - b.y);
  }

  clear() {
    this.drag = null;
    this.balls.length = 0;
    this.air = this.air.filter((g) => !g.loose && !g.passing && g.rollTo === undefined);
    this.existing = new WeakMap();
    this.floor.bank = new SnowBank(this.width, FLOOR_DEPTH);
    this.place(this.anchors, this.clearance);
  }

  private spawn(inFlight: boolean, reduced: boolean) {
    const size = this.random() ** 1.3;
    const r = 0.85 + size * (MAX_RADIUS - 0.85);
    const g: Flake = {
      r,
      distance: 1 - 0.51 * size - 0.49 * this.random(),
      x: this.random() * this.width,
      y: inFlight ? this.random() * this.height : -r,
      vx: 0,
      vy: 0,
      phase: this.random() * Math.PI * 2,
      loose: false,
    };
    if (inFlight) g.vy = terminalSpeed(g) * (reduced ? 0.4 : 1);
    this.air.push(g);
  }

  // Seed the air once, never the surfaces. Subsequent precipitation only
  // enters from the top. Density changes affect the source, not existing mass.
  private emit(density: number, reduced: boolean) {
    const target =
      Math.min(1180, ((this.width * this.height) / 2450) * [0.5, 1, 1.8][density]) * (reduced ? 0.45 : 1);
    if (!this.started) {
      this.started = true;
      for (let i = 0; i < Math.round(target); i++) this.spawn(true, reduced);
    }
    this.emission += (DT * target * (reduced ? 33 : 84)) / this.height;
    while (this.emission >= 1) {
      this.emission--;
      if (this.air.length < 1650) this.spawn(false, reduced);
    }
  }

  private landing(x: number, from: number, to: number, r: number, passing?: Flake["passing"], h = r) {
    if (to < from) return;
    for (const l of this.ledges) {
      if (l === passing || from > l.y || to + r < l.y - l.bank.maxDepth || x < l.x || x > l.x + l.bank.width)
        continue;
      if (to >= l.y - l.bank.support(x - l.x, r, h)) return l;
    }
    if (
      passing !== this.floor &&
      to + r >= this.height - FLOOR_DEPTH &&
      to >= this.height - this.floor.bank.support(x, r, h)
    )
      return this.floor;
  }

  // A loaded lip can shear along a weak layer. Cut an oblong footprint in
  // the exposed snow and carry those grains over the front of the edge.
  // The sheltered base stays put and the next snowfall fills the scar.
  private slip(ledge: SnowLedge, impact: Flake) {
    const bank = ledge.bank;
    const x = impact.x - ledge.x;
    const load = bank.overload(x, impact);
    if (!load) return;
    const depth = bank.capacity(x);
    const dir = impact.vx < 0 ? -1 : 1;
    const width = depth * clamp(1.14 * load + 0.024 * Math.abs(impact.vx), 1.2, 2.1);
    const center = x + 0.24 * width * dir;
    const fracture = clamp(0.24 + 0.065 * impact.r + 0.05 * load, 0.34, 0.52);
    const cut = (at: number) => {
      const d = (at - center) / width;
      return depth * (0.91 - fracture * (1 - d * d) ** 2 * (1 + 0.48 * d * dir));
    };
    const grains = this.take(ledge, center - width, center + width, cut);
    for (const g of grains) {
      const drift = (g.x - center) / width;
      this.release(g, ledge.x + g.x, ledge.y - g.y, impact.vx * 0.44 + drift * 21, -9 * this.random(), ledge);
    }
    return grains.length > 0;
  }

  private advance(reduced: boolean) {
    this.contacts.resolve(this.air, this.width, this.height);
    const t = this.time;
    const wind = Math.sin(t * 0.36) * 16 + Math.sin(t * 0.73) * 7;
    const b = this.breeze;
    b.speed *= Math.exp(-5 * DT);
    const speed = reduced ? 0.4 : 1;
    for (let i = this.air.length - 1; i >= 0; i--) {
      const g = this.air[i];
      if (g.rollTo !== undefined) {
        const dx = g.rollTo - g.x;
        const step = clamp(dx, -90 * DT, 90 * DT);
        g.x += step;
        g.vx = step / DT;
        const top = this.height - this.floor.bank.support(g.x, g.r, g.halfHeight);
        // Follow a crest, then fall under gravity as soon as support drops.
        if (top <= g.y + 1 && step !== dx) {
          g.y = top;
          continue;
        }
        g.rollTo = undefined;
        g.vx *= 0.25;
      }
      const from = g.y;
      if (g.passing && g.passing !== this.floor && from > g.passing.y) g.passing = undefined;
      const near = Math.max(0, 1 - ((g.x - b.x) ** 2 + (g.y - b.y) ** 2) / 11500);
      fly(g, t, DT, speed, wind, near * b.speed);
      g.x += g.vx * DT;
      if (!g.loose && g.rollTo === undefined && !g.passing && g.y < this.height - FLOOR_DEPTH) {
        if (g.x < -8) g.x += this.width + 16;
        if (g.x > this.width + 8) g.x -= this.width + 16;
      } else if (g.x < 0 || g.x > this.width) {
        g.x = clamp(g.x, 0, this.width);
        g.vx *= -0.6;
      }
      g.y += g.vy * DT;
      const ledge = this.landing(g.x, from, g.y, g.r, g.passing, g.halfHeight);
      if (ledge) {
        const bank = ledge.bank;
        // Leave headroom for pushed snow and keep the text above a card clear.
        const local = g.x - ledge.x;
        const limit = bank.capacity(local) * (g.loose ? 0.96 : 0.81);
        if (bank.count && g.vy > 32 && g.r > 1.3) {
          const pressure = clamp((g.r * g.r * g.vy) / 9200, 0, 0.24);
          bank.press(local, 2.4 * g.r, pressure);
        }
        let landed = bank.settle(g, local, limit);
        if (!landed && this.slip(ledge, g)) landed = bank.settle(g, local, limit);
        if (landed) {
          g.passing = undefined;
          this.air[i] = this.air[this.air.length - 1];
          this.air.pop();
          continue;
        }
        if (ledge === this.floor) {
          g.rollTo = bank.runoff(g, limit);
          if (g.rollTo !== undefined) {
            g.y = this.height - bank.support(g.x, g.r, g.halfHeight);
            g.vy = 0;
            continue;
          }
        }
        // A saturated patch spills in front of this edge. Continue falling
        // through its full depth without snapping down or respawning the flake.
        g.passing = ledge;
      }
      if (g.y - g.r > this.height) {
        this.escaped++;
        this.air[i] = this.air[this.air.length - 1];
        this.air.pop();
      }
    }
  }

  step(dt: number, density = -1, reduced = false) {
    this.remainder += dt;
    while (this.remainder + 1e-10 >= DT) {
      this.remainder -= DT;
      this.time += DT;
      if (density >= 0) this.emit(density, reduced);
      this.advance(reduced);
      this.advanceBalls();
    }
  }

  hit(x: number, y: number) {
    const test = (l: SnowLedge) => {
      const off = x - l.x;
      if (!l.bank.count || off < 0 || off > l.bank.width || y > l.y || y < l.y - l.bank.maxDepth - 3)
        return false;
      const height = l.bank.support(off, 2) - 2;
      return height > 0 && y >= l.y - height - 3;
    };
    return test(this.floor) ? this.floor : this.ledges.find(test);
  }

  private release(g: Flake, x: number, y: number, vx: number, vy: number, passing?: SnowLedge) {
    g.x = x;
    g.y = y;
    g.vx = vx;
    g.vy = vy;
    g.loose = true;
    g.cohesion = 1;
    g.passing = passing;
    this.air.push(g);
  }

  private take(l: SnowLedge, left: number, right: number, cut?: (x: number) => number) {
    const { taken, falling } = l.bank.take(left, right, cut);
    for (const g of falling) this.release(g, l.x + g.x, l.y - g.y, 0, 0);
    return taken;
  }

  private skim(l: SnowLedge, from: number, to: number, y: number) {
    const left = Math.min(from, to) - 3,
      right = Math.max(from, to) + 3;
    // Sample before removing anything, otherwise the brush can keep digging
    // through material it just exposed in the same pass.
    const surface = Array.from({ length: Math.ceil((right - left) / 4) + 1 }, (_, i) =>
      Math.max(0, l.y - y - 3, l.bank.support(left + i * 4, 2) - 2 - 6.25),
    );
    const grains = this.take(l, left, right, (x) => surface[Math.round((x - left) / 4)]);
    const push = clamp(7 * (to - from), -146, 146);
    for (const g of grains) {
      this.release(g, l.x + g.x, l.y - g.y, push * (0.5 + 0.55 * this.random()), -20 - 50 * this.random());
    }
  }

  private push(l: SnowLedge, from: number, to: number, y: number) {
    const sign = Math.sign(to - from);
    const range = 10;
    const depth = Math.max(0, l.y - y - 7);
    const grains = this.take(l, Math.min(from, to) - range, Math.max(from, to) + range, () => depth);
    if (!grains.length) return;
    l.bank.press(to + sign * range, 15, 0.42);
    for (const g of grains) {
      const x = to + sign * (range + this.random() * 24);
      g.halfHeight = Math.min(g.halfHeight ?? g.r, 0.84 * g.r);
      if (this.random() > 0.12 && l.bank.settle(g, x)) continue;
      this.release(
        g,
        clamp(l.x + x, 0, this.width),
        l.y - Math.max(g.y, l.bank.support(x)),
        sign * (25 + this.random() * 95),
        -40 - this.random() * 108,
      );
    }
  }

  brush(x: number, y: number, interactive: boolean) {
    const b = this.breeze,
      dx = x - b.x;
    if (interactive && Math.abs(y - b.y) < 14 && Math.abs(dx) >= 2 && Math.abs(dx) < 80) {
      const l = this.hit(x, y);
      if (l) this.skim(l, b.x - l.x, x - l.x, y);
    }
    b.speed = interactive && Math.abs(dx) < 100 ? clamp(dx * 11, -180, 180) : 0;
    b.x = x;
    b.y = y;
  }

  begin(x: number, y: number, at: number) {
    const ledge = this.hit(x, y);
    if (!ledge || this.drag) return false;
    this.drag = { ledge, x, y, startY: y, distance: 0, vx: 0, vy: 0, at, grains: [], r: 0, lifted: false };
    return true;
  }

  private lift(d: Drag) {
    const off = d.x - d.ledge.x;
    const bottom = Math.max(0, d.ledge.y - d.startY - 13);
    d.grains = this.take(d.ledge, off - 27, off + 27, (x) => bottom + 10 * ((x - off) / 27) ** 4);
    d.r = Math.sqrt(d.grains.reduce((sum, g) => sum + g.r * g.r, 0));
    d.lifted = true;
  }

  move(x: number, y: number, at: number) {
    const d = this.drag;
    if (!d) return;
    x = clamp(x, 0, this.width);
    y = clamp(y, 0, this.height);
    const dx = x - d.x,
      dy = y - d.y;
    if (!dx && !dy) return;
    const dt = clamp((at - d.at) * 0.001, 0.008, 0.08);
    d.vx = 0.45 * d.vx + (0.55 * dx) / dt;
    d.vy = 0.45 * d.vy + (0.55 * dy) / dt;
    d.distance += Math.hypot(dx, dy);
    if (!d.lifted) {
      if (d.startY - y > 9) this.lift(d);
      else if (dx && Math.abs(dx) >= Math.abs(dy)) this.push(d.ledge, d.x - d.ledge.x, x - d.ledge.x, y);
    }
    d.x = x;
    d.y = y;
    d.at = at;
  }

  end(at: number) {
    const d = this.drag;
    if (!d) return;
    if (!d.lifted && d.distance >= 6) {
      this.drag = null;
      return;
    }
    const tap = !d.lifted;
    if (tap) this.lift(d);
    if (!d.grains.length || this.balls.length >= 12) {
      this.cancel();
      return;
    }
    const moving = !tap && at - d.at < 120;
    const y = Math.min(d.y, d.ledge.y - d.ledge.bank.support(d.x - d.ledge.x, d.r) - 1);
    this.balls.push({
      x: d.x,
      y,
      r: d.r,
      grains: d.grains,
      vx: moving ? clamp(d.vx, -680, 680) : tap ? (d.x > this.width / 2 ? -100 : 100) : 0,
      vy: moving ? clamp(d.vy, -520, 130) : tap ? -360 : 0,
    });
    this.drag = null;
  }

  cancel() {
    const d = this.drag;
    if (!d) return;
    for (const g of d.grains.sort((a, b) => a.y - b.y)) {
      if (!d.ledge.bank.settle(g, g.x)) this.shed(d.ledge, [g]);
    }
    this.drag = null;
  }

  private advanceBalls() {
    for (let i = this.balls.length - 1; i >= 0; i--) {
      const b = this.balls[i],
        from = b.y;
      b.angle = (b.angle ?? 0) + clamp(b.vx / (2 * b.r), -10, 10) * DT;
      b.vy += 960 * DT;
      b.x += b.vx * DT;
      b.y += b.vy * DT;
      if (b.x < b.r || b.x > this.width - b.r) {
        b.x = clamp(b.x, b.r, this.width - b.r);
        b.vx *= -0.64;
      }
      if (b.y < b.r) {
        b.y = b.r;
        b.vy = Math.abs(b.vy) * 0.55;
      }
      const target = this.landing(b.x, from, b.y, b.r);
      if (!target) continue;
      const top = target.y - target.bank.support(b.x - target.x, b.r);
      const strength = clamp(b.vy / 520, 0.32, 1.35);
      target.bank.press(b.x - target.x, b.r * 1.6, 0.65 * strength);
      for (const g of b.grains) {
        const dx = this.random() * 2 - 1;
        const impulse = strength * (0.22 + 0.78 * this.random());
        g.halfHeight = Math.min(g.halfHeight ?? g.r, 0.83 * g.r);
        this.release(
          g,
          b.x + dx * b.r,
          top + (this.random() * 2 - 1) * b.r * Math.sqrt(1 - dx * dx),
          b.vx * 0.26 + dx * (48 + 240 * impulse),
          -15 - impulse * (168 - 55 * Math.abs(dx)),
        );
      }
      this.balls.splice(i, 1);
    }
  }
}
