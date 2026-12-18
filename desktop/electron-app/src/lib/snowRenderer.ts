import { SnowOptics } from "./snowOptics";
import { MARGIN, SAMPLES, SnowRelief } from "./snowMaterial";
import { SnowPlay, type SnowLedge } from "./snowPlay";
import type { SnowBank } from "./snowBank";

type Paint = CanvasRenderingContext2D;

function prepare(canvas: HTMLCanvasElement) {
  const { clientWidth: w, clientHeight: h } = canvas;
  const dpi = Math.min(1.5, window.devicePixelRatio || 1, Math.sqrt(4200000 / Math.max(1, w * h)));
  canvas.width = Math.max(1, Math.round(w * dpi));
  canvas.height = Math.max(1, Math.round(h * dpi));
  const c = canvas.getContext("2d")!;
  c.setTransform(dpi, 0, 0, dpi, 0, 0);
  return c;
}

type Patch = {
  canvas: HTMLCanvasElement;
  revision: number;
  light: boolean;
  relief: SnowRelief;
  pixels: ImageData;
  width: number;
  depth: number;
};

export class SnowRenderer {
  readonly play = new SnowPlay();
  foreground: DOMRect[] = [];
  light = false;
  density = 1;
  reduced = false;
  private optics = new SnowOptics();
  private patches = new Map<SnowBank, Patch>();
  private seeds = new WeakMap<SnowBank, number>();
  private visible?: SnowLedge[];
  private c: Paint;

  constructor(private canvas: HTMLCanvasElement) {
    this.c = canvas.getContext("2d")!;
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!w || !h) return;
    this.c = prepare(this.canvas);
    this.play.resize(w, h);
    this.draw(0);
  }

  brush(x: number, y: number, interactive: boolean) {
    this.play.brush(x, y, interactive);
  }

  private paintBank({ bank, x, y }: SnowLedge) {
    if (!bank.count) return;
    let patch = this.patches.get(bank);
    if (!patch || patch.width !== bank.width || patch.depth !== bank.maxDepth) {
      // Anchor details to the first deposit, even across resize or scroll.
      const seed = this.seeds.get(bank) ?? Math.floor((bank.grains().next().value?.phase ?? 0) * 137);
      this.seeds.set(bank, seed);
      const relief = new SnowRelief(bank, seed);
      const canvas = document.createElement("canvas");
      canvas.width = relief.width;
      canvas.height = relief.height;
      patch = {
        canvas,
        relief,
        pixels: new ImageData(canvas.width, canvas.height),
        revision: -1,
        light: this.light,
        width: bank.width,
        depth: bank.maxDepth,
      };
      this.patches.set(bank, patch);
    }
    const { canvas, relief, pixels } = patch;
    if (patch.revision !== bank.revision || patch.light !== this.light) {
      const area = relief.paint(bank, this.light, pixels.data);
      if (area) canvas.getContext("2d")!.putImageData(pixels, 0, 0, area.left, 0, area.width, canvas.height);
      patch.revision = bank.revision;
      patch.light = this.light;
    }
    this.c.drawImage(
      canvas,
      x - MARGIN,
      y - relief.baseline,
      canvas.width / SAMPLES,
      canvas.height / SAMPLES,
    );
  }

  draw(dt: number) {
    const { play: p, c } = this;
    p.step(dt, this.density, this.reduced);
    // Keep a scrolled card's grains, but drop its much larger pixel buffers.
    // place() publishes a new array only when the visible geometry changes.
    if (this.visible !== p.ledges) {
      this.visible = p.ledges;
      const current = new Set(p.ledges.map((l) => l.bank));
      current.add(p.floor.bank);
      for (const bank of this.patches.keys()) if (!current.has(bank)) this.patches.delete(bank);
    }
    c.clearRect(0, 0, p.width, p.height);
    for (const l of p.ledges) this.paintBank(l);
    this.paintBank(p.floor);
    this.optics.flakes(c, p.air, this.light, this.canvas.width / p.width);
    if (p.drag?.r) this.optics.scoop(c, p.drag);
    for (const ball of p.balls) this.optics.scoop(c, ball);
    for (const rect of this.foreground) c.clearRect(rect.x, rect.y, rect.width, rect.height);
  }
}
