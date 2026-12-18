import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const ts = createRequire(import.meta.url)("typescript");
const modules = {};
for (const name of ["snowBank", "snowAir", "snowPlay", "snowMaterial"]) {
  const source = fs.readFileSync(new URL("../src/lib/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  vm.runInNewContext(outputText, { module: mod, exports: mod.exports, Math, require: (id) => modules[id] });
  modules["./" + name] = mod.exports;
}
const { SnowBank } = modules["./snowBank"];
const { SnowContacts, fly } = modules["./snowAir"];
const { SnowPlay } = modules["./snowPlay"];
const { SnowRelief, SAMPLES, MARGIN } = modules["./snowMaterial"];

function scene(width = 400, height = 300) {
  let seed = 217;
  const p = new SnowPlay(() => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  p.resize(width, height);
  return p;
}
function grain(x, y = 0, r = 2) {
  return { x, y, vx: 0, vy: 0, r, phase: 0, loose: false };
}
function anchor(y, x = 0, width = 400, maxDepth = 18) {
  return { x, y, width, maxDepth, element: {} };
}
function inventory(p) {
  return [
    ...p.air,
    ...p.floor.bank.grains(),
    ...p.ledges.flatMap((l) => Array.from(l.bank.grains())),
    ...(p.drag?.grains ?? []),
    ...p.balls.flatMap((b) => b.grains),
  ];
}
// Reference identity catches recycled, cloned and lost grains even when their
// aggregate area or rendered coverage would appear unchanged.
function snapshot(p) {
  const all = inventory(p);
  const seen = new Map(all.map((g) => [g, g.r]));
  assert.equal(seen.size, all.length);
  return () => {
    const current = inventory(p);
    assert.equal(current.length, seen.size);
    assert.equal(new Set(current).size, seen.size);
    for (const g of current) assert.equal(g.r, seen.get(g));
    assert.equal(p.escaped, 0);
  };
}
function row(bank, left, right, layers = 1) {
  for (let i = 0; i < layers; i++)
    for (let x = left + (i % 2) * 2; x <= right; x += 4) assert.ok(bank.settle(grain(x), x));
}

describe("packed snow", () => {
  it("packs deeper under a load, keeps its mass and supports the neighbouring snow", () => {
    const bank = new SnowBank(200, 28);
    row(bank, 15, 184, 6);
    const before = Array.from(bank.grains());
    const state = new Map(before.map((g) => [g, [g.x, g.y, g.r]]));
    const top = bank.support(83);
    bank.press(83, 18, 0.7);
    assert.ok(bank.support(83) < top - 2);
    const after = Array.from(bank.grains());
    assert.equal(after.length, before.length);
    for (const g of after) {
      const [x, y, r] = state.get(g);
      assert.equal(r, g.r);
      assert.equal(x, g.x);
      assert.ok(g.y <= y + 1e-6);
      if (Math.abs(x - 83) > 32) assert.ok(Math.abs(g.y - y) < 1e-6);
      const h = g.halfHeight ?? r;
      assert.ok(h >= 0.57 * r && h <= r);
      assert.ok(Math.abs(bank.support(x, r, h, g.y) - g.y) < 1e-6);
    }
    const { taken, falling } = bank.take(72, 94, () => 9);
    assert.ok(taken.length > 0 && taken.every((g) => g.y + (g.halfHeight ?? g.r) > 9));
    assert.equal(taken.length + falling.length + bank.count, before.length);
    assert.ok(bank.support(83) > 0 && bank.support(83) < 9);
  });
  it("starts empty and rests on the actual curved surface of a neighbouring grain", () => {
    const bank = new SnowBank(100, 20);
    assert.equal(bank.support(40), 0);
    row(bank, 36, 44);
    const top = grain(38);
    assert.ok(bank.settle(top, 38));
    assert.equal(top.y, 2 + Math.sqrt(12));
    assert.equal(bank.support(38), top.y + top.r);
    assert.equal(bank.support(12), 0);
    assert.equal(bank.count, 4);
    assert.equal(bank.settle(grain(NaN), NaN), false);
    assert.equal(bank.settle(grain(0), 100.1), false);
  });

  it("rolls into a lower pocket and leaves an overflowing object untouched", () => {
    const bank = new SnowBank(45, 5);
    bank.settle(grain(10), 10);
    const next = grain(11);
    assert.ok(bank.settle(next, 11));
    assert.ok(next.x > 11 && next.y === 2);
    const tiny = new SnowBank(1, 5);
    tiny.settle(grain(0.5), 0.5);
    const over = grain(0.5, 42);
    assert.equal(tiny.settle(over, 0.5), false);
    assert.equal(over.y, 42);
    assert.equal(tiny.count, 1);
  });

  it("wakes a chain of grains above a removed support without disturbing a separate pile", () => {
    const bank = new SnowBank(150, 28);
    row(bank, 20, 36, 3);
    row(bank, 92, 108, 3);
    const fixed = Array.from(bank.grains())
      .filter((g) => g.x > 70)
      .map((g) => [g, g.x, g.y]);
    const { taken, falling } = bank.take(27, 29);
    assert.ok(taken.length > 0 && falling.length > 0);
    assert.ok(taken.every((g) => g.x >= 27 && g.x <= 29));
    assert.ok(falling.every((g) => (g.x < 27 || g.x > 29) && g.y > g.r));
    const rest = Array.from(bank.grains());
    for (const [g, x, y] of fixed) assert.ok(rest.includes(g) && g.x === x && g.y === y);
    for (const g of rest) {
      assert.ok(
        g.y === g.r ||
          rest.some((h) => h.y < g.y && Math.abs(Math.hypot(g.x - h.x, g.y - h.y) - g.r - h.r) < 1e-6),
      );
    }
  });

  it("packs without overlaps and returns the very same grains on a scoop and resize", () => {
    const bank = new SnowBank(150, 28);
    row(bank, 5, 144, 5);
    const initial = new Set(bank.grains());
    const { taken: held, falling } = bank.take(48, 85);
    assert.ok(held.length > 10);
    const overflow = bank.resize(68, 11);
    assert.ok(overflow.length > 0);
    const left = Array.from(bank.grains());
    for (const [i, g] of left.entries()) {
      assert.ok(g.y >= g.r && g.y + g.r <= bank.maxDepth);
      for (const h of left.slice(i + 1)) assert.ok(Math.hypot(g.x - h.x, g.y - h.y) >= g.r + h.r - 1e-8);
    }
    for (const g of [...left, ...held, ...falling, ...overflow]) assert.ok(initial.delete(g));
    assert.equal(initial.size, 0);
  });
});

describe("falling snow and contact", () => {
  it("accelerates under gravity then transfers the same flake to the first crossed ledge", () => {
    const p = scene();
    p.place([anchor(210), anchor(90)]);
    const g = grain(180);
    p.air.push(g);
    const verify = snapshot(p);
    p.step(0.1);
    verify();
    assert.ok(g.vy > 0 && g.y > 0 && g.y < 90);
    p.step(2);
    verify();
    assert.equal(p.air.length, 0);
    assert.equal(p.ledges[0].bank.count, 1);
    assert.equal(Array.from(p.ledges[0].bank.grains())[0], g);
    assert.equal(p.ledges[1].bank.count, 0);
    assert.equal(p.floor.bank.count, 0);
    const state = { ...g };
    p.step(60);
    verify();
    assert.deepEqual(g, state);
  });

  it("catches fast grains even when they cross an entire ledge between frames", () => {
    const p = scene();
    p.place([anchor(110)]);
    const g = grain(201, 95);
    g.vy = 2200;
    g.loose = true;
    p.air.push(g);
    p.step(1 / 30);
    assert.equal(Array.from(p.ledges[0].bank.grains())[0], g);
  });

  it("resolves collisions across grid cells with conserved momentum", () => {
    const a = grain(6, 30, 1.5),
      b = grain(8, 30, 2.5);
    a.vx = 14;
    b.vx = -20;
    const momentum = () => a.r ** 2 * a.vx + b.r ** 2 * b.vx;
    const before = momentum();
    new SnowContacts().resolve([a, b], 55, 55);
    assert.ok(Math.abs(momentum() - before) < 1e-8);
    assert.equal(b.x - a.x, 4);
    assert.ok(a.vx < b.vx);
  });

  it("has no prefilled shelf, and the same simulation result at 30 and 60 fps", () => {
    function run(hz) {
      const p = scene();
      p.place([anchor(130, 20, 255)]);
      assert.equal(inventory(p).length, 0);
      for (let i = 0; i < 8 * hz; i++) p.step(1 / hz, 1);
      assert.ok(p.ledges[0].bank.count > 10);
      assert.ok(p.floor.bank.count > 10);
      return inventory(p).map((g) => [g.x, g.y, g.r, g.vx, g.vy]);
    }
    assert.deepEqual(run(30), run(60));
  });

  it("changes the rate at the source without deleting or replacing in-flight particles", () => {
    const p = scene();
    p.step(0.3, 2);
    const all = new Set(inventory(p));
    p.step(0.5, 0, true);
    for (const g of inventory(p)) all.delete(g);
    assert.equal(all.size, 0);
    const verify = snapshot(p);
    p.step(15);
    assert.equal(p.air.length, 0);
    verify();
  });

  it("spills through a full shelf, lands on the next one and only exits at a full floor", () => {
    const p = scene(100, 230);
    p.place([anchor(75, 0, 100, 6), anchor(148, 0, 100)]);
    row(p.ledges[0].bank, 0, 100);
    const g = grain(50, 66);
    p.air.push(g);
    p.step(0.2);
    assert.equal(p.air.length, 1);
    p.step(2);
    assert.equal(Array.from(p.ledges[1].bank.grains())[0], g);
    assert.equal(p.escaped, 0);
    row(p.floor.bank, 0, 100, 6);
    p.air.push(grain(48, 200));
    p.step(1.2);
    assert.equal(p.air.length, 0);
    assert.equal(p.escaped, 1);
  });

  it("rolls down a crowded floor ridge before overflowing an open patch", () => {
    const p = scene();
    row(p.floor.bank, 170, 230, 6);
    const g = grain(200, 276);
    p.air.push(g);
    const verify = snapshot(p);
    p.step(0.1);
    assert.ok(g.rollTo !== undefined);
    assert.ok(Math.abs(g.x - 200) < 15);
    p.step(3);
    verify();
    assert.equal(p.air.length, 0);
    assert.ok(Math.abs(g.x - 200) > 22);
  });
});

describe("snow on the workspace", () => {
  it("only starts a drag at a real, visible pile", () => {
    const p = scene();
    const card = anchor(125, 40, 150);
    p.place([card]);
    assert.equal(p.begin(60, 124, 0), false);
    const l = p.ledges[0];
    l.bank.settle(grain(20), 20);
    assert.equal(p.hit(60, 120), l);
    assert.equal(p.begin(95, 124, 0), false);
    assert.equal(p.begin(60, 105, 0), false);
    assert.equal(p.begin(60, 126, 0), false);
    assert.ok(p.begin(60, 124, 5));
    p.cancel();
  });

  it("can brush in either direction and throws actual displaced grains into the air", () => {
    for (const direction of [1, -1]) {
      const p = scene(550, 340);
      row(p.floor.bank, 220, 314, 3);
      const verify = snapshot(p);
      const start = direction === 1 ? 220 : 313;
      assert.ok(p.begin(start, 337, 1));
      p.move(start + 95 * direction, 337, 81);
      p.end(82);
      verify();
      assert.equal(p.floor.bank.support(260), 0);
      assert.ok(p.air.length > 0);
      assert.ok(Array.from(p.floor.bank.grains()).some((g) => direction * (g.x - start) > 95));
      p.step(3);
      verify();
      assert.equal(p.air.length, 0);
    }
  });

  it("keeps all grains through hover, lift, cancel, throw, breakup and landing", () => {
    const p = scene(600, 450);
    p.place([anchor(300, 130, 320)]);
    const bank = p.ledges[0].bank;
    row(bank, 26, 290, 2);
    const verify = snapshot(p);
    p.brush(190, 298, true);
    p.brush(201, 298, true);
    verify();
    assert.equal(bank.support(65), 0);
    assert.ok(p.begin(290, 298, 1));
    p.move(290, 255, 41);
    verify();
    assert.ok(p.drag.grains.length > 0);
    p.cancel();
    verify();
    assert.equal(p.drag, null);
    assert.ok(p.begin(290, 298, 51));
    p.move(294, 248, 81);
    verify();
    const held = p.drag.grains;
    const r2 = held.reduce((sum, g) => sum + g.r ** 2, 0);
    p.end(82);
    verify();
    assert.equal(p.balls.length, 1);
    assert.ok(Math.abs(p.balls[0].r ** 2 - r2) < 1e-8);
    assert.equal(p.balls[0].grains, held);
    for (let i = 0; i < 180 && p.balls.length; i++) p.step(1 / 90);
    verify();
    assert.equal(p.balls.length, 0);
    for (const g of held) assert.ok(p.air.includes(g));
    p.step(5);
    verify();
    assert.equal(p.air.length, 0);
  });

  it("restores snow on the same scrolled card, starts new cards empty, clears hidden piles", () => {
    const p = scene();
    const a = anchor(150, 0, 200),
      b = anchor(200, 40, 200);
    p.place([a]);
    row(p.ledges[0].bank, 20, 155);
    const verify = snapshot(p);
    p.begin(60, 149, 0);
    p.move(60, 110, 40);
    p.place([b]);
    assert.equal(p.drag, null);
    assert.equal(p.ledges[0].bank.count, 0);
    p.place([{ ...a, x: 75, y: 227 }, b]);
    verify();
    assert.equal(p.hit(135, 226), p.ledges[1]);
    p.place([b]);
    p.clear();
    p.place([a, b]);
    assert.equal(inventory(p).length, 0);
    p.step(60);
    assert.equal(inventory(p).length, 0);
  });

  it("reactivates excess particles when a surface shrinks and creates none on later expansion", () => {
    const p = scene();
    const a = anchor(160, 0, 380);
    p.place([a]);
    row(p.ledges[0].bank, 20, 355, 3);
    row(p.floor.bank, 7, 385);
    const verify = snapshot(p);
    p.resize(300, 200);
    p.place([{ ...a, width: 80, maxDepth: 8 }]);
    verify();
    assert.ok(p.air.length > 0);
    p.resize(550, 410);
    p.place([a]);
    verify();
  });

  it("clearing leaves only incoming flakes, and a stopped source never refills a bank", () => {
    const p = scene(550, 420);
    p.step(6, 1);
    assert.ok(p.floor.bank.count > 0 && p.air.length > 0);
    const air = new Set(p.air);
    p.clear();
    assert.equal(p.floor.bank.count, 0);
    assert.equal(p.air.length, air.size);
    for (const g of p.air) assert.ok(air.has(g));
    p.step(12);
    assert.equal(p.air.length, 0);
    assert.ok(p.floor.bank.count > 0);
    p.clear();
    p.step(65);
    assert.equal(p.floor.bank.count, 0);
  });
});

describe("snowpack under load", () => {
  it("changes a flake's orientation and slows ordinary snow in reduced motion", () => {
    const a = grain(170, 0, 2.4),
      b = { ...a };
    const first = [];
    for (let i = 0; i < 60; i++) {
      fly(a, i / 120, 1 / 120, 1, 16, 0);
      fly(b, i / 120, 1 / 120, 0.4, 16, 0);
      first.push(a.angle);
    }
    assert.ok(Math.max(...first) - Math.min(...first) > 0.1);
    assert.ok(b.vy > 0 && b.vy < a.vy);
    const powder = { ...a, loose: true, cohesion: 1 };
    for (let i = 0; i < 240; i++) fly(powder, 1 + i / 120, 1 / 120, 1, 10, 0);
    assert.equal(powder.cohesion, 0);
  });

  it("accumulates impact stress locally and releases only existing grains", () => {
    const p = scene(430, 470);
    const a = anchor(125, 20, 390, 16);
    p.place([a]);
    const b = p.ledges[0].bank;
    row(b, 12, 372, 3);
    const rest = new Set(b.grains());
    const hit = grain(208, 113, 2.7);
    hit.vy = 160;
    const before = b.count;
    p.air.push(hit);
    p.step(1 / 120);
    assert.equal(b.count, before);
    for (let i = 0; i < 19 && b.count >= before; i++) {
      const n = grain(208, 113, 2.7);
      n.vy = 160;
      p.air.push(n);
      p.step(1 / 120);
    }
    const moved = p.air.filter((g) => rest.has(g));
    assert.ok(moved.length > 0);
    assert.ok(moved.every((g) => Math.abs(g.x - 208) < 48));
    const verify = snapshot(p);
    p.step(15);
    verify();
    assert.equal(p.air.length, 0);
    assert.ok(p.floor.bank.count > 0);
  });

  it("fits bottom controls without deleting snow when their geometry changes", () => {
    const p = scene();
    const b = p.floor.bank;
    row(b, 8, 388, 5);
    const verify = snapshot(p);
    const guards = [{ left: 135, right: 225, depth: 10 }];
    p.place([], guards);
    verify();
    assert.ok(p.air.length > 0);
    assert.ok(b.support(175) <= 10);
    assert.ok(b.support(32) > 10);
    p.step(4);
    for (const g of b.grains()) assert.ok(g.y + (g.halfHeight ?? g.r) <= b.capacity(g.x) + 1e-6);
    p.clear();
    assert.equal(p.floor.bank.capacity(175), 10);
    assert.ok(!p.floor.bank.settle(grain(175, 0, 3.2), 175, 5));
    p.place([]);
    assert.ok(p.floor.bank.capacity(175) > 10);
  });

  it("leaves a visibly shallower track when the cursor skims a deep bank", () => {
    const p = scene();
    const b = p.floor.bank;
    row(b, 48, 310, 5);
    const state = snapshot(p);
    const top = b.support(174);
    p.brush(151, 298, true);
    p.brush(178, 298, true);
    state();
    assert.ok(b.support(174) > 0 && b.support(174) < top);
    assert.ok(b.support(58) > top - 1);
  });
});

describe("snow material", () => {
  it("derives coverage solely from deposited snow and keeps lighting stable between frames", () => {
    const bank = new SnowBank(280, 27);
    const s = new SnowRelief(bank);
    const data = new Uint8ClampedArray(s.width * s.height * 4);
    s.paint(bank, false, data);
    assert.equal(
      data.some((byte) => byte !== 0),
      false,
    );
    row(bank, 60, 185, 4);
    s.paint(bank, false, data);
    const alpha = (x, y) =>
      data[((s.baseline * SAMPLES - y * SAMPLES) * s.width + Math.floor((x + MARGIN) * SAMPLES)) * 4 + 3];
    assert.equal(alpha(24, 1), 0);
    assert.ok(alpha(112, 6) > 195);
    const still = data.slice();
    assert.equal(s.paint(bank, false, data), undefined);
    assert.deepEqual(data, still);
    const shade = (x, y) =>
      data[((s.baseline * SAMPLES - y * SAMPLES) * s.width + Math.floor((x + MARGIN) * SAMPLES)) * 4];
    assert.ok(shade(120, 12) > shade(120, 1));
    s.paint(bank, true, data);
    assert.notDeepEqual(data, still);
    bank.take(88, 144);
    s.paint(bank, true, data);
    assert.equal(alpha(112, 1), 0);
    assert.equal(alpha(112, 6), 0);
    assert.ok(alpha(160, 6) > 195);
  });

  it("matches a full repaint after multiple local deposits, scoops and compression", () => {
    const b = new SnowBank(510, 26);
    row(b, 8, 498, 4);
    const patch = new SnowRelief(b);
    const data = new Uint8ClampedArray(patch.width * patch.height * 4);
    patch.paint(b, false, data);
    b.take(202, 249);
    const dirty = patch.paint(b, false, data);
    assert.ok(dirty.left > 0 && dirty.width < patch.width / 2);
    b.press(84, 19, 0.4);
    b.settle(grain(250), 250);
    patch.paint(b, false, data);
    const fresh = new SnowRelief(b);
    const other = new Uint8ClampedArray(data.length);
    fresh.paint(b, false, other);
    for (let i = 0; i < data.length; i += 4) {
      assert.equal(data[i + 3], other[i + 3]);
      if (data[i + 3]) for (let n = 0; n < 3; n++) assert.equal(data[i + n], other[i + n]);
    }
  });
});
