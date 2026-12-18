import { MAX_RADIUS, type Grain } from "./snowBank";

export type Flake = Grain & {
  passing?: { y: number };
  rollTo?: number;
  tilt?: number;
  angle?: number;
  cohesion?: number;
};
const CELL = Math.ceil(2 * MAX_RADIUS);

export function terminalSpeed(g: Flake) {
  const near = 1 - (g.distance ?? 0.5);
  return 24 + 18 * g.r + 65 * near * near;
}

// Each wave advects an eddy. Its velocity is perpendicular to its spatial
// gradient, so groups drift together without collapsing onto a single line.
// The last term is a flake's own tumble, independent of the shared air flow.
export function fly(g: Flake, time: number, dt: number, speed: number, wind: number, breeze: number) {
  const { x, y, phase, r } = g;
  const near = 1 - (g.distance ?? 0.5);
  const a = Math.sin(0.004 * x + 0.011 * y - 0.73 * time + near);
  const b = Math.sin(0.013 * x - 0.009 * y + 0.49 * time - 1.6 * near);
  const c = Math.sin(0.015 * x + 0.027 * y - 1.07 * time + 0.8 * near);
  const gust = wind + 17 * a - 8 * b + 6 * c;
  const lift = -6.2 * a - 11.6 * b - 3.4 * c;
  const tilt = Math.sin(phase + time * (1.96 + near * 0.74) + 0.61 * b + 0.26 * c);
  g.tilt = tilt;
  g.angle = phase + 0.62 * tilt + 0.45 * a + 0.24 * c + (0.26 * g.vx) / 50;
  // Dislodged snow initially travels as a clump. As it breaks up, individual
  // flakes expose more area to the flow and gradually regain ordinary drag.
  const clump = g.loose ? Math.max(0, (g.cohesion ?? 1) - dt / (0.52 + 0.25 * r)) : 0;
  if (g.loose) g.cohesion = clump;
  const fall = terminalSpeed(g);
  const drag = 410 / fall;
  const drift = gust * (0.61 + near * 0.72) + tilt * (6 + r * 4.6) + breeze;
  const ax = (drift * speed - g.vx) * drag;
  const ay = 410 * speed + drag * ((lift + fall * 0.14 * tilt) * speed - g.vy);
  g.vx += (ax + (((gust + breeze) * speed - g.vx) * (3.45 - 0.37 * r) - ax) * clump) * dt;
  g.vy += (ay + (680 + lift - (4.7 - 0.85 * r) * g.vy - ay) * clump) * dt;
}

function collide(a: Flake, b: Flake) {
  const dx = a.x - b.x,
    dy = a.y - b.y;
  const d2 = dx * dx + dy * dy,
    radii = a.r + b.r;
  if (d2 >= radii * radii) return;
  const d = Math.sqrt(d2);
  const nx = d ? dx / d : 1,
    ny = d ? dy / d : 0;
  // Mass is proportional to disc area. Split contact correction and the
  // inelastic normal impulse inversely to mass, leaving tangential drift alone.
  const share = (b.r * b.r) / (a.r * a.r + b.r * b.r);
  const gap = radii - d;
  const impulse = -1.16 * Math.min(0, (a.vx - b.vx) * nx + (a.vy - b.vy) * ny);
  a.x += nx * gap * share;
  a.y += ny * gap * share;
  b.x -= nx * gap * (1 - share);
  b.y -= ny * gap * (1 - share);
  a.vx += nx * impulse * share;
  a.vy += ny * impulse * share;
  b.vx -= nx * impulse * (1 - share);
  b.vy -= ny * impulse * (1 - share);
}

// Uniform grid, with 1-based particle indices and 0 as the empty sentinel.
// Rebuild at every substep so even a burst of loose powder stays local.
export class SnowContacts {
  private heads = new Uint32Array(0);
  private links = new Uint32Array(0);

  resolve(air: Flake[], width: number, height: number) {
    if (air.length < 2) return;
    const stride = Math.ceil(width / CELL) + 3;
    const cells = stride * (Math.ceil(height / CELL) + 3);
    if (this.heads.length < cells) this.heads = new Uint32Array(cells);
    else this.heads.fill(0, 0, cells);
    if (this.links.length < air.length) this.links = new Uint32Array(air.length * 2);
    for (let i = 0; i < air.length; i++) {
      const a = air[i];
      if (a.passing || a.rollTo !== undefined || a.y < 0 || a.y > height || a.x < 0 || a.x > width) continue;
      const cell = (1 + Math.floor(a.y / CELL)) * stride + 1 + Math.floor(a.x / CELL);
      for (let row = cell - stride; row <= cell + stride; row += stride) {
        for (let j = row - 1; j <= row + 1; j++) {
          for (let index = this.heads[j]; index; index = this.links[index - 1]) collide(a, air[index - 1]);
        }
      }
      this.links[i] = this.heads[cell];
      this.heads[cell] = i + 1;
    }
  }
}
