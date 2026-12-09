// From-scratch Procedural 3D Architectural & Nature Mesh Builder v2
// Vertex Layout (12 floats): px, py, pz, nx, ny, nz, r, g, b, emissive, roughness, matId

import { shadeColor, hexColor, TAU } from './math.js';

export const VERTEX_FLOATS = 12;

export const MAT = {
  DEFAULT: 0,
  STONE: 1,
  MARBLE: 2,
  WOOD: 3,
  BRICK: 4,
  ROOF: 5,
  GRASS: 6,
  STAINED_GLASS: 7,
  BRASS: 8,
  PIANO: 9,
  NEON_GRID: 10,
  LAVA_ROCK: 11,
};

export class MeshBuilder {
  constructor() {
    this.verts = [];
    this.indices = [];
    this.vertCount = 0;
  }

  get indexCount() {
    return this.indices.length;
  }

  pushVertex(px, py, pz, nx, ny, nz, color, emissive = 0, roughness = 0.65, matId = 0) {
    this.verts.push(
      px, py, pz,
      nx, ny, nz,
      color[0], color[1], color[2],
      emissive,
      roughness,
      matId
    );
    return this.vertCount++;
  }

  addTriangle(p0, p1, p2, color, emissive = 0, roughness = 0.65, matId = 0) {
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    const i0 = this.pushVertex(p0[0], p0[1], p0[2], nx, ny, nz, color, emissive, roughness, matId);
    const i1 = this.pushVertex(p1[0], p1[1], p1[2], nx, ny, nz, color, emissive, roughness, matId);
    const i2 = this.pushVertex(p2[0], p2[1], p2[2], nx, ny, nz, color, emissive, roughness, matId);
    this.indices.push(i0, i1, i2);
  }

  addQuad(p0, p1, p2, p3, color, emissive = 0, roughness = 0.65, matId = 0, botAO = 1.0) {
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    const cBot = botAO < 0.99 ? shadeColor(color, botAO) : color;
    const i0 = this.pushVertex(p0[0], p0[1], p0[2], nx, ny, nz, cBot, emissive, roughness, matId);
    const i1 = this.pushVertex(p1[0], p1[1], p1[2], nx, ny, nz, cBot, emissive, roughness, matId);
    const i2 = this.pushVertex(p2[0], p2[1], p2[2], nx, ny, nz, color, emissive, roughness, matId);
    const i3 = this.pushVertex(p3[0], p3[1], p3[2], nx, ny, nz, color, emissive, roughness, matId);
    this.indices.push(i0, i1, i2, i0, i2, i3);
  }

  _tp(x, y, z, cx, cy, cz, rx, ry, rz) {
    let px = x, py = y, pz = z;
    if (rz) {
      const c = Math.cos(rz), s = Math.sin(rz);
      const tx = px * c - py * s; py = px * s + py * c; px = tx;
    }
    if (rx) {
      const c = Math.cos(rx), s = Math.sin(rx);
      const ty = py * c - pz * s; pz = py * s + pz * c; py = ty;
    }
    if (ry) {
      const c = Math.cos(ry), s = Math.sin(ry);
      const tx = px * c + pz * s; pz = -px * s + pz * c; px = tx;
    }
    return [px + cx, py + cy, pz + cz];
  }

  addBox(cx, cy, cz, sx, sy, sz, color, emissive = 0, roughness = 0.65, rotY = 0, rotX = 0, rotZ = 0, topColor = null, matId = 0, botAO = 0.84) {
    const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
    const tp = (x, y, z) => this._tp(x, y, z, cx, cy, cz, rotX, rotY, rotZ);

    const v000 = tp(-hx, -hy, -hz), v100 = tp( hx, -hy, -hz), v110 = tp( hx,  hy, -hz), v010 = tp(-hx,  hy, -hz);
    const v001 = tp(-hx, -hy,  hz), v101 = tp( hx, -hy,  hz), v111 = tp( hx,  hy,  hz), v011 = tp(-hx,  hy,  hz);

    const cTop = topColor || shadeColor(color, 1.05);
    const cSideB = shadeColor(color, 0.94);
    const cBot = shadeColor(color, 0.76);

    this.addQuad(v011, v111, v110, v010, cTop, emissive, roughness, matId, 1.0);
    this.addQuad(v000, v100, v101, v001, cBot, emissive, roughness, matId, 1.0);
    this.addQuad(v001, v101, v111, v011, color, emissive, roughness, matId, botAO);
    this.addQuad(v100, v000, v010, v110, color, emissive, roughness, matId, botAO);
    this.addQuad(v101, v100, v110, v111, cSideB, emissive, roughness, matId, botAO);
    this.addQuad(v000, v001, v011, v010, cSideB, emissive, roughness, matId, botAO);
  }

  addBeveledBlock(cx, cy, cz, sx, sy, sz, bevel, color, emissive = 0, roughness = 0.58, topColor = null, matId = 0, topMatId = null) {
    const b = Math.min(bevel, sx * 0.25, sz * 0.25, sy * 0.35);
    const tMat = topMatId !== null ? topMatId : matId;
    if (b < 0.01) {
      this.addBox(cx, cy, cz, sx, sy, sz, color, emissive, roughness, 0, 0, 0, topColor, matId);
      return;
    }
    const hx = sx * 0.5, hz = sz * 0.5;
    const y0 = cy - sy * 0.5;
    const y1 = cy + sy * 0.5 - b;
    const y2 = cy + sy * 0.5;
    const ix = hx - b, iz = hz - b;

    const cTop = topColor || shadeColor(color, 1.06);
    const cBev = shadeColor(color, 1.12);
    const cBot = shadeColor(color, 0.74);

    const b0 = [cx - hx, y0, cz + hz], b1 = [cx + hx, y0, cz + hz], b2 = [cx + hx, y0, cz - hz], b3 = [cx - hx, y0, cz - hz];
    const m0 = [cx - hx, y1, cz + hz], m1 = [cx + hx, y1, cz + hz], m2 = [cx + hx, y1, cz - hz], m3 = [cx - hx, y1, cz - hz];
    const t0 = [cx - ix, y2, cz + iz], t1 = [cx + ix, y2, cz + iz], t2 = [cx + ix, y2, cz - iz], t3 = [cx - ix, y2, cz - iz];

    this.addQuad(t0, t1, t2, t3, cTop, emissive, roughness, tMat, 1.0);
    this.addQuad(m0, m1, t1, t0, cBev, emissive, roughness * 0.85, matId, 1.0);
    this.addQuad(m1, m2, t2, t1, cBev, emissive, roughness * 0.85, matId, 1.0);
    this.addQuad(m2, m3, t3, t2, cBev, emissive, roughness * 0.85, matId, 1.0);
    this.addQuad(m3, m0, t0, t3, cBev, emissive, roughness * 0.85, matId, 1.0);
    this.addQuad(b0, b1, m1, m0, color, emissive, roughness, matId, 0.82);
    this.addQuad(b1, b2, m2, m1, shadeColor(color, 0.93), emissive, roughness, matId, 0.82);
    this.addQuad(b2, b3, m3, m2, color, emissive, roughness, matId, 0.82);
    this.addQuad(b3, b0, m0, m3, shadeColor(color, 0.93), emissive, roughness, matId, 0.82);
    this.addQuad(b3, b2, b1, b0, cBot, emissive, roughness, matId, 1.0);
  }

  addCylinder(cx, cy, cz, rBot, rTop, height, sides, color, emissive = 0, roughness = 0.65, rotX = 0, rotY = 0, rotZ = 0, matId = 0) {
    const hy = height * 0.5;
    const tp = (x, y, z) => this._tp(x, y, z, cx, cy, cz, rotX, rotY, rotZ);
    const botRing = [], topRing = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      botRing.push(tp(ca * rBot, -hy, sa * rBot));
      topRing.push(tp(ca * rTop,  hy, sa * rTop));
    }
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      const sideC = shadeColor(color, 0.93 + 0.07 * Math.cos((i / sides) * TAU));
      if (rBot > 1e-4 && rTop > 1e-4) this.addQuad(botRing[next], botRing[i], topRing[i], topRing[next], sideC, emissive, roughness, matId, 0.85);
      else if (rTop <= 1e-4) this.addTriangle(botRing[next], botRing[i], topRing[0], sideC, emissive, roughness, matId);
      else this.addTriangle(botRing[0], topRing[i], topRing[next], sideC, emissive, roughness, matId);
    }
    if (rTop > 1e-4) {
      const tc = tp(0, hy, 0);
      const c = shadeColor(color, 1.05);
      for (let i = 0; i < sides; i++) this.addTriangle(tc, topRing[(i + 1) % sides], topRing[i], c, emissive, roughness, matId);
    }
    if (rBot > 1e-4) {
      const bc = tp(0, -hy, 0);
      const c = shadeColor(color, 0.78);
      for (let i = 0; i < sides; i++) this.addTriangle(bc, botRing[i], botRing[(i + 1) % sides], c, emissive, roughness, matId);
    }
  }

  addOctahedron(cx, cy, cz, rx, ry, rz, color, emissive = 0, roughness = 0.28, matId = 0) {
    const top = [cx, cy + ry, cz], bot = [cx, cy - ry, cz];
    const ring = [[cx + rx, cy, cz], [cx, cy, cz - rz], [cx - rx, cy, cz], [cx, cy, cz + rz]];
    for (let i = 0; i < 4; i++) {
      const next = (i + 1) % 4;
      this.addTriangle(ring[i], ring[next], top, shadeColor(color, 0.95 + i * 0.04), emissive, roughness, matId);
      this.addTriangle(ring[next], ring[i], bot, shadeColor(color, 0.80 + i * 0.04), emissive, roughness, matId);
    }
  }

  addFacetedBlob(cx, cy, cz, rx, ry, rz, color, emissive = 0, roughness = 0.75, rng = null, jitter = 0.14, matId = 0) {
    const rings = 4, segs = 7, pts = [];
    const top = [cx, cy + ry * (1 + (rng ? (rng() - 0.5) * jitter : 0)), cz];
    const bot = [cx, cy - ry * (1 + (rng ? (rng() - 0.5) * jitter : 0)), cz];
    for (let r = 1; r < rings; r++) {
      const phi = (r / rings) * Math.PI;
      const sp = Math.sin(phi), cp = Math.cos(phi);
      const ring = [];
      for (let s = 0; s < segs; s++) {
        const theta = (s / segs) * TAU + (r % 2) * (Math.PI / segs);
        const j = rng ? 1 + (rng() - 0.5) * jitter * 2 : 1;
        ring.push([cx + Math.cos(theta) * sp * rx * j, cy + cp * ry * j, cz + Math.sin(theta) * sp * rz * j]);
      }
      pts.push(ring);
    }
    for (let s = 0; s < segs; s++) {
      const next = (s + 1) % segs;
      this.addTriangle(top, pts[0][next], pts[0][s], shadeColor(color, 1.04 + (rng ? (rng() - 0.5) * 0.1 : 0)), emissive, roughness, matId);
    }
    for (let r = 0; r < pts.length - 1; r++) {
      for (let s = 0; s < segs; s++) {
        const next = (s + 1) % segs;
        const sh = shadeColor(color, 0.96 - r * 0.07 + (rng ? (rng() - 0.5) * 0.1 : 0));
        this.addTriangle(pts[r][s], pts[r][next], pts[r + 1][s], sh, emissive, roughness, matId);
        this.addTriangle(pts[r][next], pts[r + 1][next], pts[r + 1][s], shadeColor(sh, 0.96), emissive, roughness, matId);
      }
    }
    const last = pts[pts.length - 1];
    for (let s = 0; s < segs; s++) this.addTriangle(bot, last[s], last[(s + 1) % segs], shadeColor(color, 0.74), emissive, roughness, matId);
  }

  addTorusRing(cx, cy, cz, majorR, minorR, majorSegs, minorSegs, color, emissive = 0, roughness = 0.3, rx = 0, ry = 0, rz = 0, matId = 0) {
    const tp = (x, y, z) => this._tp(x, y, z, cx, cy, cz, rx, ry, rz);
    const rings = [];
    for (let i = 0; i < majorSegs; i++) {
      const u = (i / majorSegs) * TAU;
      const cu = Math.cos(u), su = Math.sin(u);
      const ring = [];
      for (let j = 0; j < minorSegs; j++) {
        const v = (j / minorSegs) * TAU;
        const r = majorR + minorR * Math.cos(v);
        ring.push(tp(r * cu, minorR * Math.sin(v), r * su));
      }
      rings.push(ring);
    }
    for (let i = 0; i < majorSegs; i++) {
      const ni = (i + 1) % majorSegs;
      for (let j = 0; j < minorSegs; j++) {
        const nj = (j + 1) % minorSegs;
        this.addQuad(rings[i][j], rings[ni][j], rings[ni][nj], rings[i][nj], color, emissive, roughness, matId, 1.0);
      }
    }
  }

  // Smooth 8-sided Volumetric God Ray Light Shaft Cone (smooth radial normals -> silky edge falloff!)
  addGodRayShaft(x, y, z, width, length, tiltX, tiltZ, rotY, color, alpha = 0.24) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, tiltX, rotY, tiltZ);
    const tpN = (nx, ny, nz) => this._tp(nx, ny, nz, 0, 0, 0, tiltX, rotY, tiltZ);
    const hw = width * 0.5;
    const wTop = hw * 0.62;
    const wBot = hw * 1.38;
    const sides = 8;
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * TAU;
      const a1 = ((i + 1) / sides) * TAU;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      const n0 = tpN(c0, 0, s0);
      const n1 = tpN(c1, 0, s1);
      const p0 = tp(c0 * wBot, -length, s0 * wBot);
      const p1 = tp(c1 * wBot, -length, s1 * wBot);
      const p2 = tp(c1 * wTop, 0, s1 * wTop);
      const p3 = tp(c0 * wTop, 0, s0 * wTop);
      const i0 = this.pushVertex(p0[0], p0[1], p0[2], n0[0], n0[1], n0[2], color, 0.0, 0, 0);
      const i1 = this.pushVertex(p1[0], p1[1], p1[2], n1[0], n1[1], n1[2], color, 0.0, 0, 0);
      const i2 = this.pushVertex(p2[0], p2[1], p2[2], n1[0], n1[1], n1[2], color, alpha, 0, 0);
      const i3 = this.pushVertex(p3[0], p3[1], p3[2], n0[0], n0[1], n0[2], color, alpha, 0, 0);
      this.indices.push(i0, i1, i2, i0, i2, i3);
    }
  }

  // =================== ACT I: MISTY SUZHOU GARDEN PREFABS ===================

  // White-Plaster Jiangnan Courtyard Wall with Dark Curved Roof Coping & Circular Moon Gate (月洞门)!
  addMoonGateWall(x, y, z, totalW, wallH, gateR, rotY) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const plaster = hexColor('#f2ede4');
    const trimStone = hexColor('#7c8288');
    const roofTile = hexColor('#364152');
    const gold = hexColor('#e8bd5a');
    const redWood = hexColor('#b5332d');

    const wingW = Math.max(2.0, (totalW - gateR * 2.2) * 0.5);
    const thick = 0.95;

    // Left & Right White-Plaster Wing Walls
    for (const side of [-1, 1]) {
      const wx = side * (gateR * 1.1 + wingW * 0.5);
      let p = tp(wx, 0.35, 0);
      this.addBox(p[0], p[1], p[2], wingW, 0.7, thick + 0.22, trimStone, 0, 0.78, rotY, 0, 0, null, MAT.STONE);
      p = tp(wx, wallH * 0.5 + 0.35, 0);
      this.addBox(p[0], p[1], p[2], wingW, wallH, thick, plaster, 0, 0.75, rotY, 0, 0, null, MAT.BRICK);
      // Dark tiled eave cap on top of wing wall
      p = tp(wx, wallH + 0.55, 0);
      this.addBox(p[0], p[1], p[2], wingW + 0.4, 0.42, thick + 0.95, roofTile, 0, 0.62, rotY, 0, 0, null, MAT.ROOF);
      // Decorative lattice window cutout frame in middle of wing
      if (wingW > 3.2) {
        p = tp(wx, wallH * 0.56, 0);
        this.addBox(p[0], p[1], p[2], 1.6, 1.6, thick + 0.14, redWood, 0, 0.52, rotY, 0, 0, null, MAT.WOOD);
        this.addBox(p[0], p[1], p[2], 1.15, 1.15, thick + 0.2, hexColor('#293342'), 0, 0.65, rotY);
      }
    }

    // Center Circular Moon Gate Arch Ring (12 faceted stone arch segments forming a crisp circle!)
    const centerY = gateR + 0.25;
    const segs = 12;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI; // Top semicircle + upper spandrels
      const lx = Math.cos(a) * (gateR + 0.45);
      const ly = centerY + Math.sin(a) * (gateR + 0.35);
      const p = tp(lx, ly, 0);
      this.addBox(p[0], p[1], p[2], 1.35, 0.92, thick + 0.22, trimStone, 0, 0.7, rotY, 0, a - Math.PI * 0.5, null, MAT.STONE);
    }
    // High lintel spandrel above the Moon Gate with grand swept pagoda cornice!
    const lintelY = centerY + gateR + 1.05;
    let lp = tp(0, lintelY, 0);
    this.addBox(lp[0], lp[1], lp[2], gateR * 2.5 + 1.4, 1.45, thick + 0.15, plaster, 0, 0.72, rotY, 0, 0, null, MAT.BRICK);
    // Inscribed gold plaque above Moon Gate
    lp = tp(0, lintelY + 0.05, 0);
    this.addBox(lp[0], lp[1], lp[2], 2.4, 0.85, thick + 0.36, hexColor('#1f2636'), 0, 0.45, rotY);
    this.addBox(lp[0], lp[1], lp[2], 2.0, 0.52, thick + 0.42, gold, 0.35, 0.28, rotY, 0, 0, null, MAT.BRASS);
    // Swept double-tiled roof crown above Moon Gate
    lp = tp(0, lintelY + 0.95, 0);
    this.addBox(lp[0], lp[1], lp[2], gateR * 2.9 + 2.8, 0.52, thick + 1.9, roofTile, 0, 0.58, rotY, 0, 0, null, MAT.ROOF);
    for (const side of [-1, 1]) {
      const ep = tp(side * (gateR * 1.45 + 1.6), lintelY + 1.22, 0);
      this.addBox(ep[0], ep[1], ep[2], 1.4, 0.38, thick + 1.75, roofTile, 0, 0.58, rotY, 0, side * 0.34, null, MAT.ROOF);
      // Hanging glowing red silk lanterns flanking the Moon Gate!
      const lan = tp(side * (gateR + 0.85), centerY + 1.4, 0.82);
      this.addCylinder(lan[0], lan[1] + 0.45, lan[2], 0.04, 0.04, 0.55, 4, gold, 0.2, 0.4);
      this.addCylinder(lan[0], lan[1], lan[2], 0.32, 0.32, 0.72, 8, hexColor('#ff4d3d'), 1.55, 0.3);
      this.addBox(lan[0], lan[1] + 0.38, lan[2], 0.38, 0.1, 0.38, gold, 0.4, 0.3, rotY);
      this.addBox(lan[0], lan[1] - 0.38, lan[2], 0.38, 0.1, 0.38, gold, 0.4, 0.3, rotY);
    }
  }

  // Ornate Two-Tier Upturned-Eaves Chinese Garden Pavilion (飞檐重檐亭)
  addChinesePavilion(x, y, z, size = 6.2, height = 6.2) {
    const stone = hexColor('#d8d3c8');
    const red = hexColor('#bd352c');
    const roof = hexColor('#313e4f');
    const gold = hexColor('#f0c454');
    const h = size * 0.5;

    // Stepped carved marble base plinth
    this.addBeveledBlock(x, y + 0.35, z, size + 1.6, 0.7, size + 1.6, 0.12, stone, 0, 0.68, null, MAT.STONE);
    // 4 Corner Pillars + perimeter carved wooden beam & ornate lattice brackets
    for (const dx of [-h, h]) {
      for (const dz of [-h, h]) {
        this.addBeveledBlock(x + dx, y + 0.9, z + dz, 0.82, 0.45, 0.82, 0.06, shadeColor(stone, 0.92), 0, 0.7, null, MAT.STONE);
        this.addCylinder(x + dx, y + 0.7 + height * 0.5, z + dz, 0.28, 0.25, height, 8, red, 0, 0.48, 0, 0, 0, MAT.WOOD);
        // Hanging red lantern on each eave corner!
        this.addCylinder(x + dx * 1.18, y + height + 0.25, z + dz * 1.18, 0.24, 0.24, 0.56, 8, hexColor('#ff5940'), 1.45, 0.3);
      }
    }
    const topY = y + 0.7 + height;
    // Upper frieze lintels (high clearance for path when used as Checkpoint Gazebo!)
    this.addBox(x, topY - 0.25, z + h, size + 0.8, 0.52, 0.36, red, 0, 0.5, 0, 0, 0, null, MAT.WOOD);
    this.addBox(x, topY - 0.25, z - h, size + 0.8, 0.52, 0.36, red, 0, 0.5, 0, 0, 0, null, MAT.WOOD);
    this.addBox(x + h, topY - 0.25, z, 0.36, 0.52, size + 0.8, red, 0, 0.5, 0, 0, 0, null, MAT.WOOD);
    this.addBox(x - h, topY - 0.25, z, 0.36, 0.52, size + 0.8, red, 0, 0.5, 0, 0, 0, null, MAT.WOOD);

    // Lower Swept Roof Tier + Upturned Corner Wing Tips!
    this.addCylinder(x, topY + 0.95, z, size * 0.96, size * 0.46, 1.65, 4, roof, 0, 0.56, 0, Math.PI / 4, 0, MAT.ROOF);
    for (const dx of [-1, 1]) {
      for (const dz of [-1, 1]) {
        this.addBox(x + dx * (h + 1.25), topY + 0.58, z + dz * (h + 1.25), 0.72, 0.24, 0.72, gold, 0.25, 0.3, Math.PI / 4, 0, 0, null, MAT.BRASS);
      }
    }
    // Second Story Clerestory & Upper Pagoda Roof + Golden Lotus Spire
    this.addBox(x, topY + 2.1, z, size * 0.52, 1.15, size * 0.52, red, 0, 0.48, 0, 0, 0, null, MAT.WOOD);
    this.addBox(x, topY + 2.1, z, size * 0.56, 0.55, size * 0.36, hexColor('#ffd27a'), 0.95, 0.3);
    this.addBox(x, topY + 2.1, z, size * 0.36, 0.55, size * 0.56, hexColor('#ffd27a'), 0.95, 0.3);
    this.addCylinder(x, topY + 3.45, z, size * 0.68, 0.1, 1.85, 4, shadeColor(roof, 1.06), 0, 0.52, 0, Math.PI / 4, 0, MAT.ROOF);
    this.addOctahedron(x, topY + 4.65, z, 0.34, 0.72, 0.34, gold, 0.7, 0.22, MAT.BRASS);
  }

  // Tall Segmented Jiangnan Bamboo Grove Clump
  addBambooClump(x, y, z, scale, rng) {
    const count = 6 + Math.floor(rng() * 4);
    for (let i = 0; i < count; i++) {
      const ox = (rng() - 0.5) * 1.9 * scale;
      const oz = (rng() - 0.5) * 1.9 * scale;
      const h = (4.2 + rng() * 3.8) * scale;
      const r = (0.09 + rng() * 0.04) * scale;
      const leanX = (rng() - 0.5) * 0.16;
      const leanZ = (rng() - 0.5) * 0.16;
      const stalkCol = i % 2 === 0 ? hexColor('#4a8f4d') : hexColor('#3a7a42');
      this.addCylinder(x + ox, y + h * 0.5, z + oz, r, r * 0.78, h, 5, stalkCol, 0, 0.62, leanX, 0, leanZ);
      // Leaf tuft near top
      const tx = x + ox - Math.sin(leanZ) * h * 0.45;
      const tz = z + oz + Math.sin(leanX) * h * 0.45;
      this.addFacetedBlob(tx, y + h * 0.88, tz, 0.75 * scale, 0.42 * scale, 0.75 * scale, hexColor('#5cb056'), 0.02, 0.78, rng, 0.22);
    }
  }

  // Sculpted Taihu Scholar's Rockery on Stone Garden Pedestal (also real Courtyard Obstacle!)
  addTaihuRockery(x, y, z, scale, rng) {
    const s = scale;
    this.addBeveledBlock(x, y + 0.28 * s, z, 1.7 * s, 0.56 * s, 1.7 * s, 0.08 * s, hexColor('#cfc7ba'), 0, 0.74, null, MAT.STONE);
    const rock = hexColor('#8c9491');
    this.addFacetedBlob(x, y + 1.45 * s, z, 0.78 * s, 1.15 * s, 0.72 * s, rock, 0, 0.82, rng, 0.26, MAT.STONE);
    this.addFacetedBlob(x + 0.42 * s, y + 1.0 * s, z - 0.25 * s, 0.48 * s, 0.7 * s, 0.5 * s, shadeColor(rock, 0.92), 0, 0.82, rng, 0.24, MAT.STONE);
    this.addFacetedBlob(x - 0.28 * s, y + 2.35 * s, z + 0.18 * s, 0.46 * s, 0.55 * s, 0.42 * s, shadeColor(rock, 1.08), 0, 0.82, rng, 0.24, MAT.STONE);
  }

  addStoneLantern(x, y, z, scale, stoneColor, glowColor, lit = true) {
    const s = scale;
    this.addBeveledBlock(x, y + 0.18 * s, z, 1.15 * s, 0.36 * s, 1.15 * s, 0.08 * s, shadeColor(stoneColor, 0.88), 0, 0.78, null, MAT.STONE);
    this.addCylinder(x, y + 0.92 * s, z, 0.24 * s, 0.19 * s, 1.15 * s, 6, stoneColor, 0, 0.75, 0, 0, 0, MAT.STONE);
    this.addBeveledBlock(x, y + 1.56 * s, z, 0.92 * s, 0.22 * s, 0.92 * s, 0.06 * s, shadeColor(stoneColor, 1.02), 0, 0.72, null, MAT.STONE);
    this.addBox(x, y + 1.98 * s, z, 0.56 * s, 0.62 * s, 0.56 * s, glowColor, lit ? 1.55 : 0.15, 0.25);
    this.addCylinder(x, y + 2.52 * s, z, 0.95 * s, 0.18 * s, 0.48 * s, 4, shadeColor(stoneColor, 0.92), 0, 0.72, 0, Math.PI / 4, 0, MAT.ROOF);
    this.addOctahedron(x, y + 2.86 * s, z, 0.16 * s, 0.2 * s, 0.16 * s, shadeColor(stoneColor, 1.1), 0, 0.6);
  }

  addSakuraTree(x, y, z, scale, rng) {
    const s = scale;
    const bark = [0.34, 0.22, 0.19];
    const p1 = [0.98, 0.70, 0.80], p2 = [1.0, 0.84, 0.90], p3 = [0.91, 0.52, 0.66];
    const lean = (rng() - 0.5) * 0.18;
    this.addCylinder(x, y + 1.35 * s, z, 0.34 * s, 0.2 * s, 2.8 * s, 6, bark, 0, 0.85, lean, 0, -lean * 0.7, MAT.WOOD);
    this.addCylinder(x + 0.52 * s, y + 2.55 * s, z + 0.2 * s, 0.16 * s, 0.09 * s, 1.55 * s, 5, bark, 0, 0.85, 0.25, 0, -0.55, MAT.WOOD);
    this.addCylinder(x - 0.55 * s, y + 2.45 * s, z - 0.25 * s, 0.15 * s, 0.08 * s, 1.45 * s, 5, bark, 0, 0.85, -0.3, 0, 0.5, MAT.WOOD);
    this.addFacetedBlob(x, y + 3.65 * s, z, 1.9 * s, 1.15 * s, 1.8 * s, p1, 0.05, 0.78, rng, 0.16);
    this.addFacetedBlob(x + 1.2 * s, y + 3.15 * s, z + 0.55 * s, 1.4 * s, 0.9 * s, 1.3 * s, p2, 0.06, 0.78, rng, 0.18);
    this.addFacetedBlob(x - 1.1 * s, y + 3.0 * s, z - 0.55 * s, 1.3 * s, 0.85 * s, 1.35 * s, p3, 0.03, 0.8, rng, 0.18);
    this.addFacetedBlob(x - 0.2 * s, y + 4.4 * s, z + 0.35 * s, 1.2 * s, 0.75 * s, 1.15 * s, p2, 0.06, 0.75, rng, 0.14);
  }

  addLilyPad(x, y, z, radius, rotY, greenColor, hasLotus = false) {
    const segs = 7, center = [x, y, z], pts = [];
    for (let i = 0; i <= segs; i++) {
      const a = rotY + 0.22 + (i / segs) * (TAU - 0.44);
      pts.push([x + Math.cos(a) * radius, y, z + Math.sin(a) * radius]);
    }
    for (let i = 0; i < segs; i++) this.addTriangle(center, pts[i + 1], pts[i], greenColor, 0, 0.65);
    if (hasLotus) {
      for (let p = 0; p < 6; p++) {
        const a = rotY + (p / 6) * TAU;
        this.addOctahedron(x + Math.cos(a) * radius * 0.28, y + 0.18, z + Math.sin(a) * radius * 0.28, radius * 0.18, 0.22, radius * 0.14, [1.0, 0.78, 0.87], 0.35, 0.5);
      }
      this.addOctahedron(x, y + 0.26, z, radius * 0.14, 0.16, radius * 0.14, [1.0, 0.88, 0.35], 0.9, 0.35);
    }
  }

  // Stylized 3D Swimming Koi Fish (centered at origin, facing +X)
  addKoiFishMesh() {
    const orange = hexColor('#ff5d2e');
    const white = hexColor('#fff7eb');
    this.addOctahedron(0.1, 0, 0, 0.75, 0.22, 0.26, orange, 0.35, 0.35);
    this.addOctahedron(-0.05, 0.04, 0, 0.32, 0.22, 0.24, white, 0.3, 0.35);
    this.addOctahedron(-0.72, 0, 0, 0.35, 0.26, 0.08, white, 0.3, 0.4); // tail fin
    this.addBox(0.15, -0.05,  0.26, 0.28, 0.04, 0.26, white, 0.2, 0.4, 0.3);
    this.addBox(0.15, -0.05, -0.26, 0.28, 0.04, 0.26, white, 0.2, 0.4, -0.3);
  }

  // =================== ACT II: GOLDEN AUTUMN VALLEY PREFABS ===================

  // Cozy Half-Timbered Autumn Village Cottage with Glowing Windows & Brick Chimney!
  addAutumnCottage(x, y, z, scale = 1.0, rotY = 0) {
    const s = scale;
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const stone = hexColor('#8a8378');
    const plaster = hexColor('#f0e2ca');
    const timber = hexColor('#5c3a28');
    const roofCol = hexColor('#a3432d');
    const winGlow = hexColor('#ffbe52');

    // Stone foundation + timber-framed walls
    let p = tp(0, 0.45 * s, 0);
    this.addBox(p[0], p[1], p[2], 5.6 * s, 0.9 * s, 4.6 * s, stone, 0, 0.8, rotY, 0, 0, null, MAT.STONE);
    p = tp(0, 2.35 * s, 0);
    this.addBox(p[0], p[1], p[2], 5.2 * s, 3.0 * s, 4.2 * s, plaster, 0, 0.76, rotY, 0, 0, null, MAT.BRICK);

    // Corner half-timber framing posts
    for (const dx of [-2.55, 2.55]) {
      for (const dz of [-2.05, 2.05]) {
        p = tp(dx * s, 2.35 * s, dz * s);
        this.addBox(p[0], p[1], p[2], 0.34 * s, 3.1 * s, 0.34 * s, timber, 0, 0.75, rotY, 0, 0, null, MAT.WOOD);
      }
    }
    // Warm glowing cozy windows on front & sides!
    for (const wx of [-1.25, 1.25]) {
      p = tp(wx * s, 2.4 * s, 2.14 * s);
      this.addBox(p[0], p[1], p[2], 1.12 * s, 1.12 * s, 0.14 * s, timber, 0, 0.7, rotY);
      this.addBox(p[0], p[1], p[2], 0.86 * s, 0.86 * s, 0.2 * s, winGlow, 1.55, 0.2);
    }
    p = tp(2.64 * s, 2.4 * s, 0);
    this.addBox(p[0], p[1], p[2], 0.14 * s, 1.12 * s, 1.12 * s, timber, 0, 0.7, rotY);
    this.addBox(p[0], p[1], p[2], 0.2 * s, 0.86 * s, 0.86 * s, winGlow, 1.55, 0.2);

    // Pitched Shingled Gable Roof (2 angled slopes!)
    for (const side of [-1, 1]) {
      p = tp(0, 4.8 * s, side * 1.48 * s);
      this.addBox(p[0], p[1], p[2], 6.2 * s, 0.38 * s, 3.45 * s, roofCol, 0, 0.65, rotY, side * 0.62, 0, null, MAT.ROOF);
    }
    // Gable triangular fill walls
    this.addCylinder(tp(0, 4.55 * s, 0)[0], tp(0, 4.55 * s, 0)[1], tp(0, 4.55 * s, 0)[2], 2.5 * s, 0.2 * s, 2.1 * s, 4, plaster, 0, 0.78, 0, rotY + Math.PI / 4, 0, MAT.BRICK);

    // Brick Chimney on roof
    p = tp(1.55 * s, 5.7 * s, -0.8 * s);
    this.addBox(p[0], p[1], p[2], 0.92 * s, 2.4 * s, 0.92 * s, hexColor('#8c4235'), 0, 0.82, rotY, 0, 0, null, MAT.BRICK);
    p = tp(1.55 * s, 6.95 * s, -0.8 * s);
    this.addBox(p[0], p[1], p[2], 1.12 * s, 0.24 * s, 1.12 * s, stone, 0, 0.8, rotY);
  }

  // Valley Stone & Timber Windmill Tower (blades rotate separately!)
  addWindmillTower(x, y, z, scale = 1.0) {
    const s = scale;
    this.addCylinder(x, y + 0.6 * s, z, 3.1 * s, 2.8 * s, 1.2 * s, 10, hexColor('#857f76'), 0, 0.8, 0, 0, 0, MAT.STONE);
    this.addCylinder(x, y + 4.8 * s, z, 2.75 * s, 1.85 * s, 7.6 * s, 10, hexColor('#e8d8be'), 0, 0.74, 0, 0, 0, MAT.BRICK);
    // Wooden deck gallery halfway up
    this.addCylinder(x, y + 3.8 * s, z, 3.05 * s, 3.05 * s, 0.35 * s, 10, hexColor('#6b442a'), 0, 0.75, 0, 0, 0, MAT.WOOD);
    // Glowing cozy window
    this.addBox(x, y + 5.6 * s, z + 2.15 * s, 0.9 * s, 1.15 * s, 0.3 * s, hexColor('#ffc057'), 1.5, 0.2);
    // Conical shingled cap
    this.addCylinder(x, y + 9.8 * s, z, 2.15 * s, 0.15 * s, 2.6 * s, 10, hexColor('#8c3828'), 0, 0.64, 0, 0, 0, MAT.ROOF);
  }

  // Rotating 4-Sail Windmill Blades Mesh (centered at origin in XY plane)
  addWindmillBladesMesh(bladeLen = 5.4) {
    const wood = hexColor('#5e3b24');
    const sail = hexColor('#f5ebd6');
    this.addCylinder(0, 0, 0, 0.45, 0.45, 1.1, 8, wood, 0, 0.72, Math.PI * 0.5, 0, 0, MAT.WOOD);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      const mid = bladeLen * 0.52;
      this.addBox(ca * mid, sa * mid, 0, bladeLen, 0.24, 0.22, wood, 0, 0.74, 0, 0, a, null, MAT.WOOD);
      // Latticed canvas sail panel
      const sailMid = bladeLen * 0.58;
      this.addBox(
        ca * sailMid - sa * 0.48,
        sa * sailMid + ca * 0.48,
        0.04,
        bladeLen * 0.74, 0.88, 0.08,
        sail, 0.05, 0.8, 0, 0, a
      );
    }
  }

  addMapleTree(x, y, z, scale, rng) {
    const s = scale;
    const bark = [0.28, 0.18, 0.14];
    const pal = [[0.90, 0.26, 0.15], [0.96, 0.48, 0.14], [0.99, 0.74, 0.18], [0.76, 0.17, 0.14]];
    const c1 = pal[Math.floor(rng() * pal.length)];
    const c2 = pal[Math.floor(rng() * pal.length)];
    const c3 = pal[Math.floor(rng() * pal.length)];
    this.addCylinder(x, y + 1.45 * s, z, 0.34 * s, 0.20 * s, 2.9 * s, 6, bark, 0, 0.86, 0, 0, 0, MAT.WOOD);
    this.addCylinder(x + 0.45 * s, y + 2.6 * s, z, 0.15 * s, 0.08 * s, 1.4 * s, 5, bark, 0, 0.86, 0, 0, -0.5, MAT.WOOD);
    this.addCylinder(x - 0.45 * s, y + 2.5 * s, z, 0.14 * s, 0.08 * s, 1.35 * s, 5, bark, 0, 0.86, 0, 0, 0.48, MAT.WOOD);
    this.addFacetedBlob(x, y + 3.9 * s, z, 1.85 * s, 1.15 * s, 1.85 * s, c1, 0.07, 0.76, rng, 0.18);
    this.addFacetedBlob(x + 1.05 * s, y + 3.25 * s, z + 0.4 * s, 1.3 * s, 0.85 * s, 1.25 * s, c2, 0.09, 0.76, rng, 0.18);
    this.addFacetedBlob(x - 1.0 * s, y + 3.35 * s, z - 0.45 * s, 1.3 * s, 0.88 * s, 1.25 * s, c3, 0.06, 0.76, rng, 0.18);
  }

  addPineTree(x, y, z, scale, rng, foliageColor = [0.20, 0.48, 0.34]) {
    const s = scale;
    this.addCylinder(x, y + 0.95 * s, z, 0.26 * s, 0.16 * s, 2.0 * s, 6, [0.33, 0.22, 0.16], 0, 0.88, 0, 0, 0, MAT.WOOD);
    for (let i = 0; i < 4; i++) {
      const ly = y + (1.7 + i * 1.15) * s;
      const r = (1.65 - i * 0.33) * s;
      const h = (1.75 - i * 0.18) * s;
      this.addCylinder(x, ly + h * 0.3, z, r, 0.05, h, 7, shadeColor(foliageColor, 0.88 + i * 0.09), 0, 0.8, 0, i * 0.45, 0);
    }
  }

  addFallenLog(x, y, z, len, rotY) {
    this.addCylinder(x, y + 0.42, z, 0.42, 0.38, len, 7, hexColor('#63412b'), 0, 0.85, Math.PI * 0.5, rotY, 0, MAT.WOOD);
    // Mossy cap tuft on top
    this.addBox(x, y + 0.72, z, 0.45, 0.22, len * 0.4, hexColor('#58874a'), 0, 0.85, rotY);
  }

  addWoodenFence(x, y, z, len, rotY) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const wood = hexColor('#7a5134');
    const posts = Math.max(2, Math.round(len / 2.2) + 1);
    for (let i = 0; i < posts; i++) {
      const lx = -len * 0.5 + (i / (posts - 1)) * len;
      const p = tp(lx, 0.65, 0);
      this.addBox(p[0], p[1], p[2], 0.22, 1.35, 0.22, wood, 0, 0.82, rotY, 0, 0, null, MAT.WOOD);
    }
    let r1 = tp(0, 0.95, 0);
    this.addBox(r1[0], r1[1], r1[2], len, 0.16, 0.12, shadeColor(wood, 1.08), 0, 0.8, rotY, 0, 0, null, MAT.WOOD);
    r1 = tp(0, 0.48, 0);
    this.addBox(r1[0], r1[1], r1[2], len, 0.16, 0.12, shadeColor(wood, 1.04), 0, 0.8, rotY, 0, 0, null, MAT.WOOD);
  }

  // =================== ACT III: GRAND GOTHIC CATHEDRAL PREFABS ===================

  // Full Gothic Cathedral Nave Bay (Tall Walls + Stained-Glass Windows + Vaulted Rib Arch + Flying Buttresses!)
  addCathedralBay(x, y, z, span, wallH, bayDepth, rotY, addVaultRib = true) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const stone = hexColor('#6e6873');
    const trim = hexColor('#9c939e');
    const darkStone = hexColor('#4b4654');
    const gold = hexColor('#e0b354');
    const half = span * 0.5;

    for (const side of [-1, 1]) {
      const wx = side * half;
      // Lower wainscot stone wall
      let p = tp(wx, 1.6, 0);
      this.addBox(p[0], p[1], p[2], 1.15, 3.2, bayDepth, darkStone, 0, 0.72, rotY, 0, 0, null, MAT.STONE);

      // Tall clustered gothic pier columns at bay ends
      for (const bz of [-bayDepth * 0.48, bayDepth * 0.48]) {
        p = tp(wx, wallH * 0.5, bz);
        this.addBeveledBlock(p[0], p[1], p[2], 1.65, wallH, 1.65, 0.12, stone, 0, 0.66, null, MAT.STONE);
        // Capital & exterior pinnacle spire!
        p = tp(wx + side * 0.75, wallH + 2.2, bz);
        this.addCylinder(p[0], p[1], p[2], 0.65, 0.04, 4.4, 4, trim, 0, 0.6, 0, rotY + Math.PI / 4, 0, MAT.STONE);
        // Exterior Flying Buttress wing
        p = tp(wx + side * 2.2, wallH * 0.38, bz);
        this.addBox(p[0], p[1], p[2], 1.6, wallH * 0.76, 1.35, darkStone, 0, 0.74, rotY, 0, 0, null, MAT.STONE);
        p = tp(wx + side * 1.4, wallH * 0.78, bz);
        this.addBox(p[0], p[1], p[2], 2.2, 0.75, 0.9, trim, 0, 0.65, rotY, 0, side * 0.42, null, MAT.STONE);
      }

      // MASSIVE LUMINOUS POINTED GOTHIC STAINED-GLASS LANCET WINDOW between piers!
      const winH = wallH - 4.4;
      const winW = bayDepth - 2.1;
      p = tp(wx, 3.2 + winH * 0.5, 0);
      this.addBox(p[0], p[1], p[2], 0.35, winH, winW, [1, 1, 1], 1.15, 0.14, rotY, 0, 0, null, MAT.STAINED_GLASS, 1.0);
      // Pointed Gothic spandrel shoulders framing top corners into a pointed arch!
      for (const szSide of [-1, 1]) {
        p = tp(wx, 3.2 + winH - 0.9, szSide * (winW * 0.36));
        this.addBox(p[0], p[1], p[2], 0.65, 2.2, winW * 0.42, darkStone, 0, 0.7, rotY, szSide * 0.55, 0, null, MAT.STONE);
      }
      // Slender Gothic tracery stone mullions dividing twin lancets
      for (const mz of [-winW * 0.25, 0, winW * 0.25]) {
        p = tp(wx, 3.2 + winH * 0.5, mz);
        this.addBox(p[0], p[1], p[2], 0.56, winH, 0.20, darkStone, 0, 0.7, rotY);
      }
      p = tp(wx, 3.2 + winH * 0.62, 0);
      this.addBox(p[0], p[1], p[2], 0.56, 0.22, winW + 0.1, darkStone, 0, 0.7, rotY);

      // Upper clerestory cornice
      p = tp(wx, wallH - 0.55, 0);
      this.addBox(p[0], p[1], p[2], 1.5, 1.2, bayDepth, trim, 0, 0.64, rotY, 0, 0, null, MAT.STONE);
    }

    // Pointed Overhead Vaulted Stone Rib Arch spanning the entire Cathedral Nave!
    if (addVaultRib) {
      const segs = 5;
      const apexY = wallH + span * 0.34;
      for (const side of [-1, 1]) {
        for (let i = 0; i < segs; i++) {
          const t0 = i / segs, t1 = (i + 1) / segs;
          const x0 = side * half * Math.pow(1 - t0, 1.1);
          const y0 = wallH - 0.8 + (apexY - wallH + 0.8) * Math.sin(t0 * Math.PI * 0.5);
          const x1 = side * half * Math.pow(1 - t1, 1.1);
          const y1 = wallH - 0.8 + (apexY - wallH + 0.8) * Math.sin(t1 * Math.PI * 0.5);
          const segLen = Math.hypot(x1 - x0, y1 - y0) + 0.28;
          const angle = Math.atan2(y1 - y0, x1 - x0);
          const p = tp((x0 + x1) * 0.5, (y0 + y1) * 0.5, 0);
          this.addBox(p[0], p[1], p[2], segLen, 0.92, 1.05, trim, 0, 0.62, rotY, 0, angle, null, MAT.STONE);
        }
      }
      const key = tp(0, apexY, 0);
      this.addOctahedron(key[0], key[1], key[2], 0.55, 0.72, 0.55, gold, 0.75, 0.25, MAT.BRASS);
    }
  }

  // Grand Cathedral Portal Archway with Colossal Luminous Stained-Glass Rose Window overhead!
  addRoseWindowPortal(x, y, z, span, height, rotY) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const stone = hexColor('#68616e');
    const trim = hexColor('#9e95a3');
    const half = span * 0.5;

    for (const side of [-1, 1]) {
      let p = tp(side * half, height * 0.5, 0);
      this.addBeveledBlock(p[0], p[1], p[2], 2.2, height, 2.2, 0.14, stone, 0, 0.68, null, MAT.STONE);
      p = tp(side * half, height + 2.8, 0);
      this.addCylinder(p[0], p[1], p[2], 1.1, 0.05, 5.6, 4, trim, 0, 0.62, 0, rotY + Math.PI / 4, 0, MAT.STONE);
    }
    // High lintel & giant glowing Rose Window disc above the doorway!
    const roseY = height - 2.6;
    let rp = tp(0, roseY, 0);
    this.addBox(rp[0], rp[1], rp[2], span + 1.8, 5.4, 1.4, stone, 0, 0.68, rotY, 0, 0, null, MAT.STONE);
    this.addCylinder(rp[0], rp[1], rp[2], 2.45, 2.45, 1.68, 16, [1, 1, 1], 1.65, 0.15, Math.PI * 0.5, rotY, 0, MAT.STAINED_GLASS);
    this.addTorusRing(rp[0], rp[1], rp[2], 2.52, 0.28, 20, 6, trim, 0, 0.55, Math.PI * 0.5, rotY, 0, MAT.STONE);
    // Steep Gothic gable peak
    rp = tp(0, height + 2.6, 0);
    this.addCylinder(rp[0], rp[1], rp[2], span * 0.62, 0.1, 5.4, 4, hexColor('#3a3545'), 0, 0.62, 0, rotY + Math.PI / 4, 0, MAT.ROOF);
  }

  // Carved Oak Cathedral Pew (real solid Nave obstacle!)
  addCathedralPew(x, y, z, len, rotY) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const oak = hexColor('#593827');
    const trim = hexColor('#784c34');
    let p = tp(0, 0.52, 0);
    this.addBox(p[0], p[1], p[2], len, 0.22, 0.85, oak, 0, 0.62, rotY, 0, 0, null, MAT.WOOD);
    p = tp(0, 1.02, -0.34);
    this.addBox(p[0], p[1], p[2], len, 0.95, 0.18, trim, 0, 0.58, rotY, 0, 0, null, MAT.WOOD);
    for (const side of [-1, 1]) {
      p = tp(side * (len * 0.5 - 0.1), 0.72, 0);
      this.addBox(p[0], p[1], p[2], 0.22, 1.44, 0.96, oak, 0, 0.62, rotY, 0, 0, null, MAT.WOOD);
    }
  }

  // Ornate Golden Cathedral Candelabra with 5 Lit Glowing Candles
  addCandelabra(x, y, z, scale = 1.0) {
    const s = scale;
    const brass = hexColor('#d4a448');
    const flame = hexColor('#ffcf5e');
    this.addCylinder(x, y + 0.18 * s, z, 0.58 * s, 0.24 * s, 0.36 * s, 8, brass, 0.1, 0.28, 0, 0, 0, MAT.BRASS);
    this.addCylinder(x, y + 1.45 * s, z, 0.12 * s, 0.09 * s, 2.3 * s, 6, brass, 0.1, 0.26, 0, 0, 0, MAT.BRASS);
    this.addBox(x, y + 2.48 * s, z, 1.35 * s, 0.12 * s, 0.12 * s, brass, 0.15, 0.25, 0, 0, 0, null, MAT.BRASS);
    for (const ox of [-0.62, -0.31, 0, 0.31, 0.62]) {
      const cy = y + (2.78 + (ox === 0 ? 0.18 : 0)) * s;
      this.addCylinder(x + ox * s, cy, z, 0.07 * s, 0.07 * s, 0.52 * s, 6, hexColor('#fff5e0'), 0.25, 0.5);
      this.addOctahedron(x + ox * s, cy + 0.38 * s, z, 0.09 * s, 0.18 * s, 0.09 * s, flame, 2.2, 0.15);
    }
  }

  // Suspended Wrought-Iron & Gold Cathedral Chandelier (centered at top anchor)
  addChandelierMesh() {
    const iron = hexColor('#36323d');
    const brass = hexColor('#deb052');
    const flame = hexColor('#ffd263');
    this.addCylinder(0, -1.6, 0, 0.06, 0.06, 3.2, 6, iron, 0, 0.5);
    this.addTorusRing(0, -3.2, 0, 1.85, 0.12, 18, 6, brass, 0.15, 0.26, 0, 0, 0, MAT.BRASS);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU;
      const cx = Math.cos(a) * 1.85, cz = Math.sin(a) * 1.85;
      this.addCylinder(cx, -2.85, cz, 0.08, 0.08, 0.55, 6, hexColor('#fff4db'), 0.3, 0.5);
      this.addOctahedron(cx, -2.45, cz, 0.1, 0.22, 0.1, flame, 2.4, 0.12);
    }
  }

  addClockworkGear(teeth, outerR, innerR, thickness, color, rimColor) {
    const segs = teeth * 2, hz = thickness * 0.5;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * TAU, a1 = ((i + 1) / segs) * TAU;
      const rOuter = i % 2 === 0 ? outerR : outerR * 0.84;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      const p0f = [c0 * innerR, s0 * innerR, hz], p1f = [c0 * rOuter, s0 * rOuter, hz];
      const p2f = [c1 * rOuter, s1 * rOuter, hz], p3f = [c1 * innerR, s1 * innerR, hz];
      const p0b = [c0 * innerR, s0 * innerR, -hz], p1b = [c0 * rOuter, s0 * rOuter, -hz];
      const p2b = [c1 * rOuter, s1 * rOuter, -hz], p3b = [c1 * innerR, s1 * innerR, -hz];
      const fc = i % 2 === 0 ? rimColor : color;
      this.addQuad(p0f, p1f, p2f, p3f, fc, 0.08, 0.28, MAT.BRASS, 1.0);
      this.addQuad(p3b, p2b, p1b, p0b, shadeColor(fc, 0.86), 0.05, 0.28, MAT.BRASS, 1.0);
      this.addQuad(p1f, p1b, p2b, p2f, rimColor, 0.1, 0.25, MAT.BRASS, 1.0);
    }
    this.addCylinder(0, 0, 0, innerR * 0.36, innerR * 0.36, thickness * 1.45, 8, rimColor, 0.15, 0.24, Math.PI * 0.5, 0, 0, MAT.BRASS);
    for (let s = 0; s < 5; s++) {
      const a = (s / 5) * TAU;
      this.addBox(Math.cos(a) * innerR * 0.55, Math.sin(a) * innerR * 0.55, 0, innerR * 0.95, innerR * 0.16, thickness * 0.72, color, 0.05, 0.32, 0, 0, a, null, MAT.BRASS);
    }
  }

  addWaterwheel(radius, width, woodColor, metalColor) {
    this.addTorusRing(0, 0,  width * 0.42, radius, 0.18, 18, 6, woodColor, 0, 0.75, Math.PI * 0.5, 0, 0, MAT.WOOD);
    this.addTorusRing(0, 0, -width * 0.42, radius, 0.18, 18, 6, woodColor, 0, 0.75, Math.PI * 0.5, 0, 0, MAT.WOOD);
    this.addCylinder(0, 0, 0, 0.42, 0.42, width * 1.3, 8, metalColor, 0.05, 0.34, Math.PI * 0.5, 0, 0, MAT.BRASS);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      this.addBox(Math.cos(a) * radius, Math.sin(a) * radius, 0, 0.75, 0.14, width * 0.96, shadeColor(woodColor, 0.9), 0, 0.78, 0, 0, a, null, MAT.WOOD);
      if (i % 2 === 0) {
        this.addBox(Math.cos(a) * radius * 0.5, Math.sin(a) * radius * 0.5, width * 0.38, radius, 0.16, 0.14, woodColor, 0, 0.75, 0, 0, a, null, MAT.WOOD);
        this.addBox(Math.cos(a) * radius * 0.5, Math.sin(a) * radius * 0.5, -width * 0.38, radius, 0.16, 0.14, woodColor, 0, 0.75, 0, 0, a, null, MAT.WOOD);
      }
    }
  }

  // =================== ACT IV: CELESTIAL PIANO & STARLIT SANCTUARY PREFABS ===================

  // Organic Sloped Low-Poly Autumn Meadow Hill (replaces 90-degree brick boxes!)
  addRollingHill(x, y, z, rBot, rTop, height, grassColor, slopeColor, rng) {
    const sides = 8;
    const rot = rng ? rng() * TAU : 0.2;
    this.addCylinder(x, y + height * 0.44, z, rBot, rTop, height * 0.88, sides, slopeColor, 0, 0.86, 0, rot, 0, MAT.GRASS);
    this.addCylinder(x, y + height * 0.94, z, rTop * 1.04, rTop * 0.72, height * 0.24, sides, grassColor, 0, 0.82, 0, rot, 0, MAT.GRASS);
  }

  // Ornate Suzhou Garden Side Hall (粉墙黛瓦 pitched roof building with glowing lattice windows!)
  addSuzhouHall(x, y, z, w, d, h, rotY = 0) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const plaster = hexColor('#f0ebe0');
    const stone = hexColor('#8d8c86');
    const roof = hexColor('#313e50');
    const wood = hexColor('#a6372e');
    const glow = hexColor('#ffd27a');

    let p = tp(0, 0.4, 0);
    this.addBox(p[0], p[1], p[2], w + 0.8, 0.8, d + 0.8, stone, 0, 0.78, rotY, 0, 0, null, MAT.STONE);
    p = tp(0, 0.8 + h * 0.5, 0);
    this.addBox(p[0], p[1], p[2], w, h, d, plaster, 0, 0.74, rotY, 0, 0, null, MAT.DEFAULT);
    // Red pillars & glowing timber lattice windows along front
    for (const wx of [-w * 0.28, 0, w * 0.28]) {
      p = tp(wx, 0.8 + h * 0.52, d * 0.5 + 0.08);
      this.addBox(p[0], p[1], p[2], 1.25, 1.5, 0.14, wood, 0, 0.55, rotY, 0, 0, null, MAT.WOOD);
      this.addBox(p[0], p[1], p[2], 0.92, 1.15, 0.2, glow, 1.15, 0.25, rotY);
    }
    // Swept double-slope dark tiled roof with upturned eaves!
    const roofY = 0.8 + h + 0.85;
    for (const side of [-1, 1]) {
      p = tp(0, roofY, side * d * 0.34);
      this.addBox(p[0], p[1], p[2], w + 2.2, 0.36, d * 0.78, roof, 0, 0.56, rotY, side * 0.46, 0, null, MAT.ROOF);
    }
    p = tp(0, roofY + 0.92, 0);
    this.addBox(p[0], p[1], p[2], w + 2.5, 0.34, 0.52, shadeColor(roof, 1.15), 0, 0.55, rotY, 0, 0, null, MAT.ROOF);
  }

  // Sculpted Gothic Stone Archway Frame surrounding Act III Bronze Double Doors!
  addGothicDoorFrame(x, y, z, width, rotY, stoneCol = null, trimCol = null, glowCol = null) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const stone = stoneCol || hexColor('#635c6e');
    const trim = trimCol || hexColor('#9c92a6');
    const gold = glowCol || hexColor('#e0b354');
    const half = width * 0.5 + 0.65;
    const h = 5.4;

    for (const side of [-1, 1]) {
      let p = tp(side * half, 0.35, 0);
      this.addBeveledBlock(p[0], p[1], p[2], 1.35, 0.7, 1.35, 0.08, stone, 0, 0.68, null, MAT.STONE);
      p = tp(side * half, h * 0.5 + 0.3, 0);
      this.addBox(p[0], p[1], p[2], 0.95, h, 1.05, stone, 0, 0.66, rotY, 0, 0, null, MAT.STONE);
      // Tall pinnacle finial atop column
      p = tp(side * half, h + 1.4, 0);
      this.addCylinder(p[0], p[1], p[2], 0.48, 0.04, 2.2, 4, trim, 0, 0.6, 0, rotY + Math.PI / 4, 0, MAT.STONE);
    }
    // Pointed gothic arch lintel above the sliding doors
    let lp = tp(0, h + 0.55, 0);
    this.addBox(lp[0], lp[1], lp[2], half * 2 + 1.2, 0.95, 1.12, trim, 0, 0.62, rotY, 0, 0, null, MAT.STONE);
    lp = tp(0, h + 1.55, 0);
    this.addCylinder(lp[0], lp[1], lp[2], half * 0.85, 0.08, 1.85, 4, stone, 0, 0.64, 0, rotY + Math.PI / 4, 0, MAT.STONE);
    lp = tp(0, h + 0.55, 0);
    this.addOctahedron(lp[0], lp[1], lp[2], 0.32, 0.58, 0.66, gold, 1.35, 0.22, MAT.BRASS);
  }

  // Sculpted Giant Physical 3D Grand Piano Key Tile with authentic elongated recessed ebony sharp keys!
  addPianoKeyTile(sx, sy, sz, dir, isGold = false) {
    const ivory = isGold ? hexColor('#ffe8a6') : hexColor('#e8f0ff');
    const sideDark = isGold ? hexColor('#8a6523') : hexColor('#16213e');
    const trim = isGold ? hexColor('#ffd866') : hexColor('#42d9f5');
    const ebony = hexColor('#0c1120');
    const ebonyTop = hexColor('#1d263d');

    // Main glossy ivory keyboard deck
    this.addBeveledBlock(0, -sy * 0.5, 0, sx, sy, sz, 0.10, sideDark, 0.10, 0.16, ivory, MAT.PIANO, MAT.PIANO);

    const keySpan = dir === 0 ? sx : sz;
    const keys = Math.max(2, Math.floor(keySpan / 1.5));
    const step = keySpan / keys;
    for (let i = 0; i < keys; i++) {
      const pos = -keySpan * 0.5 + (i + 0.5) * step;
      const divider = -keySpan * 0.5 + i * step;
      // Crisp dark key divider grooves between white piano keys
      if (i > 0) {
        if (dir === 0) this.addBox(divider, -0.01, 0, 0.06, 0.06, sz - 0.08, sideDark, 0.1, 0.25);
        else this.addBox(0, -0.01, divider, sx - 0.08, 0.06, 0.06, sideDark, 0.1, 0.25);
      }
      // Authentic piano octave grouping (2 blacks, gap, 3 blacks, gap) placed sleekly along back/outer edge of the ivory keys!
      const oct = i % 7;
      if (oct === 0 || oct === 1 || oct === 3 || oct === 4 || oct === 5) {
        if (dir === 0) {
          // Elongated glossy ebony sharp key running along back edge (-Z side) cleanly outside center line!
          this.addBeveledBlock(pos, 0.11, -sz * 0.36, step * 0.54, 0.24, sz * 0.34, 0.03, ebony, 0.04, 0.10, ebonyTop, MAT.PIANO, MAT.PIANO);
          // Luminous starlight under-strip along front edge
          this.addBox(pos, -0.05, sz * 0.5 - 0.06, step * 0.88, 0.12, 0.12, trim, 1.2, 0.18);
        } else {
          this.addBeveledBlock(sx * 0.36, 0.11, pos, sx * 0.34, 0.24, step * 0.54, 0.03, ebony, 0.04, 0.10, ebonyTop, MAT.PIANO, MAT.PIANO);
          this.addBox(-sx * 0.5 + 0.06, -0.05, pos, 0.12, 0.12, step * 0.88, trim, 1.2, 0.18);
        }
      }
    }
  }

  addGothicLightArch(x, y, z, span, height, rotY, darkColor, silverColor, glowColor) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const half = span * 0.5, baseH = height * 0.58;
    for (const side of [-1, 1]) {
      const px = side * half;
      let p = tp(px, 0.45, 0);
      this.addBeveledBlock(p[0], p[1], p[2], 1.25, 0.9, 1.25, 0.1, darkColor, 0, 0.35, null, MAT.MARBLE);
      p = tp(px, baseH * 0.5 + 0.4, 0);
      this.addBox(p[0], p[1], p[2], 0.72, baseH, 0.78, darkColor, 0, 0.32, rotY, 0, 0, null, MAT.MARBLE);
      p = tp(px - side * 0.37, baseH * 0.5 + 0.4, 0);
      this.addBox(p[0], p[1], p[2], 0.12, baseH - 0.6, 0.22, glowColor, 1.7, 0.2, rotY);
      p = tp(px + side * 0.38, baseH + 1.2, 0);
      this.addCylinder(p[0], p[1], p[2], 0.32, 0.03, 2.4, 4, silverColor, 0.25, 0.28, 0, rotY + Math.PI / 4, 0, MAT.BRASS);
    }
    const apexY = height, segs = 5;
    for (const side of [-1, 1]) {
      for (let i = 0; i < segs; i++) {
        const t0 = i / segs, t1 = (i + 1) / segs, tm = (t0 + t1) * 0.5;
        const x0 = side * half * Math.pow(1 - t0, 1.15), y0 = baseH + 0.4 + (apexY - baseH - 0.4) * Math.sin(t0 * Math.PI * 0.5);
        const x1 = side * half * Math.pow(1 - t1, 1.15), y1 = baseH + 0.4 + (apexY - baseH - 0.4) * Math.sin(t1 * Math.PI * 0.5);
        const segLen = Math.hypot(x1 - x0, y1 - y0) + 0.18, angle = Math.atan2(y1 - y0, x1 - x0);
        const xm = (x0 + x1) * 0.5, ym = (y0 + y1) * 0.5;
        let p = tp(xm, ym, 0);
        this.addBox(p[0], p[1], p[2], segLen, 0.56, 0.62, darkColor, 0, 0.32, rotY, 0, angle);
        p = tp(xm - side * 0.16 * (1 - tm), ym - 0.26, 0);
        this.addBox(p[0], p[1], p[2], segLen * 0.92, 0.14, 0.24, glowColor, 1.8, 0.2, rotY, 0, angle);
      }
    }
    const ap = tp(0, apexY + 0.55, 0);
    this.addOctahedron(ap[0], ap[1], ap[2], 0.35, 0.72, 0.35, glowColor, 1.85, 0.18);
  }

  addCrystalCluster(x, y, z, scale, rng, color, glowColor) {
    const count = 4 + Math.floor(rng() * 3);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * TAU + rng() * 0.5;
      const dist = i === 0 ? 0 : (0.35 + rng() * 0.45) * scale;
      const h = (i === 0 ? 2.6 + rng() * 1.4 : 1.1 + rng() * 1.3) * scale;
      const r = (i === 0 ? 0.42 : 0.24 + rng() * 0.14) * scale;
      const tiltX = i === 0 ? (rng() - 0.5) * 0.12 : Math.sin(a) * (0.2 + rng() * 0.25);
      const tiltZ = i === 0 ? (rng() - 0.5) * 0.12 : -Math.cos(a) * (0.2 + rng() * 0.25);
      const px = x + Math.cos(a) * dist, pz = z + Math.sin(a) * dist;
      const c = i % 2 === 0 ? color : glowColor;
      const em = i === 0 ? 0.85 : 0.45 + rng() * 0.55;
      this.addCylinder(px, y + h * 0.4, pz, r, r * 0.88, h * 0.78, 6, c, em, 0.20, tiltX, a, tiltZ, MAT.PIANO);
      this.addCylinder(px - Math.sin(tiltZ) * h * 0.48, y + h * 0.9, pz + Math.sin(tiltX) * h * 0.48, r * 0.88, 0.02, h * 0.34, 6, shadeColor(c, 1.2), em * 1.2, 0.16, tiltX, a, tiltZ, MAT.PIANO);
    }
  }

  addMountainPeak(x, y, z, radius, height, baseColor, peakColor, rng) {
    const sides = 7, ring0 = [], ring1 = [];
    const apex = [x + (rng() - 0.5) * radius * 0.15, y + height, z + (rng() - 0.5) * radius * 0.15];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * TAU;
      const r0 = radius * (0.82 + rng() * 0.34), r1 = radius * (0.42 + rng() * 0.18);
      ring0.push([x + Math.cos(a) * r0, y, z + Math.sin(a) * r0]);
      ring1.push([x + Math.cos(a + 0.18) * r1, y + height * (0.52 + rng() * 0.14), z + Math.sin(a + 0.18) * r1]);
    }
    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      const cBot = shadeColor(baseColor, 0.86 + rng() * 0.2);
      const cTop = shadeColor(peakColor, 0.92 + rng() * 0.16);
      this.addTriangle(ring0[next], ring0[i], ring1[i], cBot, 0, 0.88, MAT.DEFAULT);
      this.addTriangle(ring0[next], ring1[i], ring1[next], shadeColor(cBot, 0.95), 0, 0.88, MAT.DEFAULT);
      this.addTriangle(ring1[next], ring1[i], apex, cTop, 0, 0.82, MAT.DEFAULT);
    }
  }

  addCrownMesh() {
    const gold = [1.0, 0.80, 0.22], bright = [1.0, 0.93, 0.48], ruby = [0.98, 0.22, 0.36], sapph = [0.22, 0.84, 1.0];
    this.addCylinder(0, -0.22, 0, 0.56, 0.62, 0.34, 10, gold, 0.65, 0.2, 0, 0, 0, MAT.BRASS);
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * TAU, ca = Math.cos(a), sa = Math.sin(a);
      this.addCylinder(ca * 0.58, 0.26, sa * 0.58, 0.22, 0.03, 0.7, 4, bright, 0.75, 0.2, -sa * 0.18, a, ca * 0.18, MAT.BRASS);
      this.addOctahedron(ca * 0.66, 0.65, sa * 0.66, 0.11, 0.12, 0.11, i % 2 === 0 ? ruby : sapph, 1.5, 0.15);
      this.addOctahedron(ca * 0.62, -0.22, sa * 0.62, 0.09, 0.1, 0.09, i % 2 === 0 ? sapph : ruby, 1.4, 0.15);
    }
  }

  addDiamondMesh(color = [0.35, 0.92, 1.0], glow = 1.1) {
    this.addOctahedron(0, 0.12, 0, 0.48, 0.72, 0.48, color, glow, 0.15);
    this.addOctahedron(0, 0.12, 0, 0.26, 0.42, 0.26, [1, 1, 1], glow * 1.5, 0.1);
  }

  addCheckpointCrystalMesh() {
    this.addOctahedron(0, 1.8, 0, 0.55, 1.35, 0.55, [0.42, 0.95, 1.0], 1.4, 0.15);
    this.addTorusRing(0, 1.8, 0, 1.05, 0.08, 16, 6, [1.0, 0.84, 0.34], 0.9, 0.2, 0.45, 0, 0.2, MAT.BRASS);
    this.addTorusRing(0, 1.8, 0, 0.82, 0.06, 16, 6, [0.85, 0.98, 1.0], 1.1, 0.2, -0.5, 0.4, 0.35);
  }

  addAstrolabeRing(radius, tube, color, glowColor) {
    this.addTorusRing(0, 0, 0, radius, tube, 28, 6, color, 0.55, 0.22, 0, 0, 0, MAT.BRASS);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      this.addOctahedron(Math.cos(a) * radius, 0, Math.sin(a) * radius, tube * 1.9, tube * 2.2, tube * 1.9, glowColor, 1.6, 0.18);
    }
  }

  // Sheared 3D Sloped Ramp Deck with flush sloped side curbs & solid skirt!
  addSlopedDeck(x0, y0, z0, x1, y1, z1, dir, width, thickness, baseCol, topCol, trimCol, em = 0, rough = 0.52, matId = 1, topMatId = 1, trimEm = 0.15, padStart = false, padEnd = false, skirtDepth = 0) {
    const hw = width * 0.5;
    const extS = padStart ? hw : 0.22;
    const extE = padEnd ? hw : 0.22;
    const th = thickness;
    const curbH = 0.16;
    const curbW = 0.18;

    if (dir === 0) {
      const xs = Math.min(x0, x1), xe = Math.max(x0, x1);
      const yA = x0 <= x1 ? y0 : y1;
      const yB = x0 <= x1 ? y1 : y0;
      const zMin = z0 - hw, zMax = z0 + hw;

      if (extS > 0.05) {
        this.addBeveledBlock((xs - extS + xs) * 0.5, yA - th * 0.5, z0, extS + 0.04, th, width, 0.10, baseCol, em, rough, topCol, matId, topMatId);
      }
      if (extE > 0.05) {
        this.addBeveledBlock((xe + xe + extE) * 0.5, yB - th * 0.5, z0, extE + 0.04, th, width, 0.10, baseCol, em, rough, topCol, matId, topMatId);
      }

      const t0 = [xs, yA, zMax], t1 = [xe, yB, zMax], t2 = [xe, yB, zMin], t3 = [xs, yA, zMin];
      const b0 = [xs, yA - th, zMax], b1 = [xe, yB - th, zMax], b2 = [xe, yB - th, zMin], b3 = [xs, yA - th, zMin];
      this.addQuad(t0, t1, t2, t3, topCol, em, rough, topMatId, 1.0);
      this.addQuad(b3, b2, b1, b0, shadeColor(baseCol, 0.72), em, rough, matId, 1.0);
      this.addQuad(b0, b1, t1, t0, baseCol, em, rough, matId, 0.82);
      this.addQuad(b2, b3, t3, t2, baseCol, em, rough, matId, 0.82);
      this.addQuad(b1, b2, t2, t1, shadeColor(baseCol, 0.92), em, rough, matId, 0.85);
      this.addQuad(b3, b0, t0, t3, shadeColor(baseCol, 0.92), em, rough, matId, 0.85);

      for (const s of [-1, 1]) {
        const cz0 = z0 + s * (hw - curbW * 0.55);
        const cZmin = cz0 - curbW * 0.5, cZmax = cz0 + curbW * 0.5;
        const ct0 = [xs, yA + 0.03, cZmax], ct1 = [xe, yB + 0.03, cZmax], ct2 = [xe, yB + 0.03, cZmin], ct3 = [xs, yA + 0.03, cZmin];
        const cb0 = [xs, yA - curbH, cZmax], cb1 = [xe, yB - curbH, cZmax], cb2 = [xe, yB - curbH, cZmin], cb3 = [xs, yA - curbH, cZmin];
        this.addQuad(ct0, ct1, ct2, ct3, trimCol, trimEm, 0.25, MAT.BRASS, 1.0);
        this.addQuad(cb0, cb1, ct1, ct0, trimCol, trimEm * 0.8, 0.25, MAT.BRASS, 0.9);
        this.addQuad(cb2, cb3, ct3, ct2, trimCol, trimEm * 0.8, 0.25, MAT.BRASS, 0.9);
      }

      if (skirtDepth > 0.2) {
        const yBotA = yA - th - skirtDepth, yBotB = yB - th - skirtDepth;
        const szMin = z0 - hw * 0.72, szMax = z0 + hw * 0.72;
        const sb0 = [xs, yBotA, szMax], sb1 = [xe, yBotB, szMax], sb2 = [xe, yBotB, szMin], sb3 = [xs, yBotA, szMin];
        const st0 = [xs, yA - th, szMax], st1 = [xe, yB - th, szMax], st2 = [xe, yB - th, szMin], st3 = [xs, yA - th, szMin];
        const wallC = shadeColor(baseCol, 0.76);
        this.addQuad(sb0, sb1, st1, st0, wallC, 0, 0.82, matId, 0.72);
        this.addQuad(sb2, sb3, st3, st2, wallC, 0, 0.82, matId, 0.72);
        this.addQuad(sb1, sb2, st2, st1, shadeColor(wallC, 0.92), 0, 0.82, matId, 0.72);
        this.addQuad(sb3, sb0, st0, st3, shadeColor(wallC, 0.92), 0, 0.82, matId, 0.72);
      }
    } else {
      const zs = Math.max(z0, z1), ze = Math.min(z0, z1);
      const yA = z0 >= z1 ? y0 : y1;
      const yB = z0 >= z1 ? y1 : y0;
      const xMin = x0 - hw, xMax = x0 + hw;

      if (extS > 0.05) {
        this.addBeveledBlock(x0, yA - th * 0.5, (zs + zs + extS) * 0.5, width, th, extS + 0.04, 0.10, baseCol, em, rough, topCol, matId, topMatId);
      }
      if (extE > 0.05) {
        this.addBeveledBlock(x0, yB - th * 0.5, (ze - extE + ze) * 0.5, width, th, extE + 0.04, 0.10, baseCol, em, rough, topCol, matId, topMatId);
      }

      const t0 = [xMin, yA, zs], t1 = [xMax, yA, zs], t2 = [xMax, yB, ze], t3 = [xMin, yB, ze];
      const b0 = [xMin, yA - th, zs], b1 = [xMax, yA - th, zs], b2 = [xMax, yB - th, ze], b3 = [xMin, yB - th, ze];
      this.addQuad(t0, t1, t2, t3, topCol, em, rough, topMatId, 1.0);
      this.addQuad(b3, b2, b1, b0, shadeColor(baseCol, 0.72), em, rough, matId, 1.0);
      this.addQuad(b0, b1, t1, t0, baseCol, em, rough, matId, 0.82);
      this.addQuad(b2, b3, t3, t2, baseCol, em, rough, matId, 0.82);
      this.addQuad(b1, b2, t2, t1, shadeColor(baseCol, 0.92), em, rough, matId, 0.85);
      this.addQuad(b3, b0, t0, t3, shadeColor(baseCol, 0.92), em, rough, matId, 0.85);

      for (const s of [-1, 1]) {
        const cx0 = x0 + s * (hw - curbW * 0.55);
        const cXmin = cx0 - curbW * 0.5, cXmax = cx0 + curbW * 0.5;
        const ct0 = [cXmin, yA + 0.03, zs], ct1 = [cXmax, yA + 0.03, zs], ct2 = [cXmax, yB + 0.03, ze], ct3 = [cXmin, yB + 0.03, ze];
        const cb0 = [cXmin, yA - curbH, zs], cb1 = [cXmax, yA - curbH, zs], cb2 = [cXmax, yB - curbH, ze], cb3 = [cXmin, yB - curbH, ze];
        this.addQuad(ct0, ct1, ct2, ct3, trimCol, trimEm, 0.25, MAT.BRASS, 1.0);
        this.addQuad(cb1, cb2, ct2, ct1, trimCol, trimEm * 0.8, 0.25, MAT.BRASS, 0.9);
        this.addQuad(cb3, cb0, ct0, ct3, trimCol, trimEm * 0.8, 0.25, MAT.BRASS, 0.9);
      }

      if (skirtDepth > 0.2) {
        const yBotA = yA - th - skirtDepth, yBotB = yB - th - skirtDepth;
        const sxMin = x0 - hw * 0.72, sxMax = x0 + hw * 0.72;
        const sb0 = [sxMin, yBotA, zs], sb1 = [sxMax, yBotA, zs], sb2 = [sxMax, yBotB, ze], sb3 = [sxMin, yBotB, ze];
        const st0 = [sxMin, yA - th, zs], st1 = [sxMax, yA - th, zs], st2 = [sxMax, yB - th, ze], st3 = [sxMin, yB - th, ze];
        const wallC = shadeColor(baseCol, 0.76);
        this.addQuad(sb0, sb1, st1, st0, wallC, 0, 0.82, matId, 0.72);
        this.addQuad(sb2, sb3, st3, st2, wallC, 0, 0.82, matId, 0.72);
        this.addQuad(sb1, sb2, st2, st1, shadeColor(wallC, 0.92), 0, 0.82, matId, 0.72);
        this.addQuad(sb3, sb0, st0, st3, shadeColor(wallC, 0.92), 0, 0.82, matId, 0.72);
      }
    }
  }

  // Continuous 3D Heightfield Landscape Ribbon flanking & cradling the undulating path!
  // Continuous 3D Heightfield Landscape Ribbon with smooth painterly vertex normals & slope-aware tinting!
  addHeightfieldBand(samples, allSamples, halfSpan, stepAlong, stepAcross, yOffsetFn, colorFn, matId = 0, roughness = 0.84, baseBedFn = null, smoothNormals = true) {
    if (!samples || samples.length < 2) return;
    const spine = [];
    let lastX = samples[0].x, lastZ = samples[0].z;
    spine.push(samples[0]);
    for (let i = 1; i < samples.length; i++) {
      const s = samples[i];
      if (Math.hypot(s.x - lastX, s.z - lastZ) >= stepAlong || i === samples.length - 1) {
        spine.push(s);
        lastX = s.x; lastZ = s.z;
      }
    }
    if (spine.length < 2) return;

    const rows = spine.length;
    const cols = Math.round((halfSpan * 2) / stepAcross) + 1;
    const gridPts = [];
    const gridMeta = [];
    const invSqrt2 = 0.70710678;

    const queryRoadClearance = (wx, wz) => {
      let minD2 = 1e9;
      let nearest = allSamples[0];
      for (let k = 0; k < allSamples.length; k += 2) {
        const ps = allSamples[k];
        const dx = wx - ps.x, dz = wz - ps.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < minD2) { minD2 = d2; nearest = ps; }
      }
      return { dist: Math.sqrt(minD2), sample: nearest };
    };

    for (let r = 0; r < rows; r++) {
      const sp = spine[r];
      const rowPts = [], rowMeta = [];
      for (let c = 0; c < cols; c++) {
        const lat = -halfSpan + c * stepAcross;
        const wx = sp.x + lat * invSqrt2;
        const wz = sp.z + lat * invSqrt2;
        const { dist, sample } = queryRoadClearance(wx, wz);

        const roadKeep = sample.width * 0.5 + 2.2;
        const tRelief = Math.max(0, Math.min(1, (dist - roadKeep) / 7.5));
        const smoothRelief = tRelief * tRelief * (3 - 2 * tRelief);

        let wy;
        if (baseBedFn) {
          wy = baseBedFn(wx, wz, dist, sample, smoothRelief);
          if (dist < sample.width * 0.5 + 2.6) {
            wy = Math.min(wy, sample.y - 0.035);
          }
        } else if (sample.kind === 'jump') {
          const chasmDrop = (1 - smoothRelief) * 14.0;
          wy = sample.y - 2.4 - chasmDrop + yOffsetFn(wx, wz, dist) * smoothRelief * 0.5;
          if (dist < sample.width * 0.5 + 2.6) {
            wy = Math.min(wy, sample.y - 1.55);
          }
        } else {
          const baseBed = sample.y - 1.5;
          const relief = yOffsetFn(wx, wz, dist);
          wy = baseBed + relief * smoothRelief;
          if (dist < sample.width * 0.5 + 2.6) {
            wy = Math.min(wy, sample.y - 1.55);
          }
        }
        rowPts.push([wx, wy, wz]);
        rowMeta.push({ dist, smoothRelief });
      }
      gridPts.push(rowPts);
      gridMeta.push(rowMeta);
    }

    if (smoothNormals) {
      const gridIdx = [];
      for (let r = 0; r < rows; r++) {
        const rowIdx = [];
        const r0 = Math.max(0, r - 1), r1 = Math.min(rows - 1, r + 1);
        for (let c = 0; c < cols; c++) {
          const c0 = Math.max(0, c - 1), c1 = Math.min(cols - 1, c + 1);
          const p = gridPts[r][c];
          const pL = gridPts[r][c0], pR = gridPts[r][c1];
          const pB = gridPts[r0][c], pF = gridPts[r1][c];
          const ux = pR[0] - pL[0], uy = pR[1] - pL[1], uz = pR[2] - pL[2];
          const vx = pF[0] - pB[0], vy = pF[1] - pB[1], vz = pF[2] - pB[2];
          let nx = uy * vz - uz * vy;
          let ny = uz * vx - ux * vz;
          let nz = ux * vy - uy * vx;
          if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
          const len = Math.hypot(nx, ny, nz) || 1;
          nx /= len; ny /= len; nz /= len;
          const m = gridMeta[r][c];
          const col = colorFn(p[0], p[1], p[2], m.dist, m.smoothRelief, ny);
          rowIdx.push(this.pushVertex(p[0], p[1], p[2], nx, ny, nz, col, 0, roughness, matId));
        }
        gridIdx.push(rowIdx);
      }
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const i00 = gridIdx[r][c], i10 = gridIdx[r + 1][c], i01 = gridIdx[r][c + 1], i11 = gridIdx[r + 1][c + 1];
          this.indices.push(i00, i01, i10, i01, i11, i10);
        }
      }
    } else {
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const p00 = gridPts[r][c], p10 = gridPts[r + 1][c], p01 = gridPts[r][c + 1], p11 = gridPts[r + 1][c + 1];
          const m0 = gridMeta[r][c], m1 = gridMeta[r + 1][c + 1];
          this.addTriangle(p00, p01, p10, colorFn(p00[0], p00[1], p00[2], m0.dist, m0.smoothRelief, 0.9), 0, roughness, matId);
          this.addTriangle(p01, p11, p10, colorFn(p11[0], p11[1], p11[2], m1.dist, m1.smoothRelief, 0.9), 0, roughness, matId);
        }
      }
    }
  }

  // =================== VALORANT "DIE FOR YOU" 5-ACT PREFABS ===================

  addSplitSkyscraper(x, y, z, w, d, h, rotY = 0, accentCol = [0.22, 0.90, 1.0]) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const body = hexColor('#273142');
    const trim = hexColor('#3f4d66');
    const h1 = h * 0.62, h2 = h * 0.38;

    let p = tp(0, h1 * 0.5, 0);
    this.addBeveledBlock(p[0], p[1], p[2], w, h1, d, 0.18, body, 0, 0.45, trim, MAT.NEON_GRID);
    p = tp(0, h1 + h2 * 0.5, 0);
    this.addBeveledBlock(p[0], p[1], p[2], w * 0.72, h2, d * 0.72, 0.14, shadeColor(body, 1.12), 0, 0.42, trim, MAT.NEON_GRID);
    for (const bandY of [h1 * 0.48, h1 - 0.35, h1 + h2 - 0.5]) {
      const bw = bandY > h1 ? w * 0.76 : w * 1.03;
      const bd = bandY > h1 ? d * 0.76 : d * 1.03;
      p = tp(0, bandY, 0);
      this.addBox(p[0], p[1], p[2], bw, 0.36, bd, accentCol, 1.45, 0.2, rotY);
    }
    p = tp(0, h + 2.2, 0);
    this.addCylinder(p[0], p[1], p[2], 0.16, 0.04, 4.4, 6, trim, 0.1, 0.35, 0, 0, 0, MAT.BRASS);
    p = tp(0, h + 4.5, 0);
    this.addOctahedron(p[0], p[1], p[2], 0.25, 0.35, 0.25, accentCol, 1.9, 0.15);
  }

  addHoloBillboard(x, y, z, w, h, rotY = 0, color = [1.0, 0.28, 0.36]) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const frame = hexColor('#1c2433');
    let p = tp(0, h * 0.35, 0);
    this.addCylinder(p[0], p[1], p[2], 0.22, 0.18, h * 0.7, 6, frame, 0, 0.4);
    p = tp(0, h * 0.85, 0);
    this.addBox(p[0], p[1], p[2], w + 0.4, h * 0.55 + 0.4, 0.28, frame, 0, 0.4, rotY);
    this.addBox(p[0], p[1], p[2], w, h * 0.55, 0.34, color, 1.4, 0.2, rotY);
    this.addBox(p[0], p[1], p[2], w * 0.55, 0.22, 0.40, [1, 1, 1], 1.75, 0.15, rotY, 0, 0.35);
  }

  addRadianiteCrate(x, y, z, scale = 1.0, rotY = 0) {
    const s = scale;
    const steel = hexColor('#2a3542'), dark = hexColor('#182029'), rad = hexColor('#36f29d');
    this.addBeveledBlock(x, y + 0.85 * s, z, 1.7 * s, 1.7 * s, 1.7 * s, 0.12 * s, steel, 0, 0.42, dark, MAT.NEON_GRID);
    this.addBox(x, y + 0.85 * s, z, 1.76 * s, 0.26 * s, 1.25 * s, rad, 1.45, 0.2, rotY);
    this.addBox(x, y + 0.85 * s, z, 1.25 * s, 0.26 * s, 1.76 * s, rad, 1.45, 0.2, rotY);
    this.addBox(x, y + 1.72 * s, z, 1.15 * s, 0.08 * s, 1.15 * s, rad, 1.1, 0.2, rotY);
  }

  addSpikeDevice(x, y, z, scale = 1.0) {
    const s = scale;
    const shell = hexColor('#252d3d'), cyan = hexColor('#4ef2ff'), red = hexColor('#ff364c');
    this.addCylinder(x, y + 0.12 * s, z, 1.05 * s, 0.9 * s, 0.24 * s, 6, shell, 0.1, 0.35);
    this.addCylinder(x, y + 1.05 * s, z, 0.48 * s, 0.24 * s, 1.65 * s, 6, shell, 0.1, 0.32);
    this.addOctahedron(x, y + 1.95 * s, z, 0.32 * s, 0.55 * s, 0.32 * s, cyan, 1.8, 0.15);
    this.addTorusRing(x, y + 1.25 * s, z, 0.72 * s, 0.06 * s, 14, 6, red, 1.65, 0.2, 0.3, 0, 0.2);
  }

  addOrbitalSphere(x, y, z, radius = 5.5) {
    const dark = hexColor('#13161f'), crim = hexColor('#ff2e44');
    this.addFacetedBlob(x, y, z, radius, radius, radius, dark, 0.04, 0.35, null, 0.03);
    this.addTorusRing(x, y, z, radius * 1.25, 0.22, 24, 6, crim, 1.65, 0.2, 0.35, 0.2, -0.2);
    this.addTorusRing(x, y, z, radius * 1.48, 0.14, 24, 6, hexColor('#a3b4cc'), 0.65, 0.25, -0.45, 0.5, 0.2);
  }

  addFireWallArch(x, y, z, span, height, rotY = 0) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const obs = hexColor('#1f1829'), fire = hexColor('#ff6e1a'), gold = hexColor('#ffd242');
    const half = span * 0.5;
    for (const side of [-1, 1]) {
      let p = tp(side * half, height * 0.45, 0);
      this.addBox(p[0], p[1], p[2], 1.15, height * 0.9, 1.15, obs, 0.05, 0.4, rotY, 0, side * 0.08, null, MAT.LAVA_ROCK);
      p = tp(side * (half - 0.52), height * 0.45, 0);
      this.addBox(p[0], p[1], p[2], 0.22, height * 0.85, 0.45, fire, 1.85, 0.15, rotY);
      p = tp(side * (half + 1.1), height * 0.72, 0);
      this.addBox(p[0], p[1], p[2], 2.2, 0.55, 0.6, fire, 1.55, 0.2, rotY, 0, side * 0.48);
    }
    let ap = tp(0, height * 0.95, 0);
    this.addBox(ap[0], ap[1], ap[2], span + 1.4, 0.75, 0.95, obs, 0.08, 0.35, rotY, 0, 0, null, MAT.LAVA_ROCK);
    this.addBox(ap[0], ap[1], ap[2], span * 0.82, 0.28, 1.08, gold, 1.85, 0.15, rotY);
    ap = tp(0, height + 1.15, 0);
    this.addOctahedron(ap[0], ap[1], ap[2], 0.55, 1.1, 0.55, fire, 1.95, 0.15);
  }

  addSageJadeWall(x, y, z, len, height, rotY = 0, rng = null) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const jade = hexColor('#29e3a8'), teal = hexColor('#148f7c');
    const blocks = Math.max(2, Math.round(len / 1.4));
    for (let i = 0; i < blocks; i++) {
      const lx = -len * 0.5 + (i + 0.5) * (len / blocks);
      const h = height * (0.72 + (rng ? rng() * 0.48 : 0.25));
      const tilt = rng ? (rng() - 0.5) * 0.18 : 0.06;
      const p = tp(lx, h * 0.45, 0);
      this.addCylinder(p[0], p[1], p[2], 0.62, 0.14, h, 5, i % 2 === 0 ? jade : teal, 0.65, 0.22, 0, rotY + i * 0.5, tilt, MAT.PIANO);
    }
  }

  addSageBlossomTree(x, y, z, scale = 1.0, rng) {
    const s = scale;
    const bark = hexColor('#364540');
    const w1 = hexColor('#eefaf5'), w2 = hexColor('#baf7e4'), w3 = hexColor('#ffffff');
    this.addCylinder(x, y + 1.45 * s, z, 0.36 * s, 0.20 * s, 3.0 * s, 6, bark, 0, 0.85, 0, 0, 0, MAT.WOOD);
    this.addCylinder(x + 0.55 * s, y + 2.7 * s, z + 0.2 * s, 0.16 * s, 0.09 * s, 1.6 * s, 5, bark, 0, 0.85, 0.25, 0, -0.55, MAT.WOOD);
    this.addCylinder(x - 0.55 * s, y + 2.55 * s, z - 0.2 * s, 0.15 * s, 0.08 * s, 1.5 * s, 5, bark, 0, 0.85, -0.28, 0, 0.5, MAT.WOOD);
    this.addFacetedBlob(x, y + 3.8 * s, z, 2.0 * s, 1.2 * s, 1.9 * s, w1, 0.22, 0.65, rng, 0.16);
    this.addFacetedBlob(x + 1.25 * s, y + 3.25 * s, z + 0.5 * s, 1.4 * s, 0.9 * s, 1.3 * s, w2, 0.28, 0.62, rng, 0.18);
    this.addFacetedBlob(x - 1.1 * s, y + 3.1 * s, z - 0.5 * s, 1.35 * s, 0.85 * s, 1.35 * s, w3, 0.24, 0.62, rng, 0.18);
  }

  addChampionsPortal(x, y, z, span, height, rotY = 0) {
    const tp = (lx, ly, lz) => this._tp(lx, ly, lz, x, y, z, 0, rotY, 0);
    const obs = hexColor('#161826'), gold = hexColor('#ffd85c'), crim = hexColor('#ff2e4c');
    const half = span * 0.5;
    for (const side of [-1, 1]) {
      let p = tp(side * half, height * 0.45, 0);
      this.addBox(p[0], p[1], p[2], 1.45, height * 0.9, 1.45, obs, 0.1, 0.28, rotY, 0, -side * 0.12, null, MAT.MARBLE);
      p = tp(side * (half - 0.6), height * 0.45, 0);
      this.addBox(p[0], p[1], p[2], 0.24, height * 0.88, 0.5, gold, 1.7, 0.2, rotY, 0, -side * 0.12);
      p = tp(side * (half + 1.8), height * 0.82, 0);
      this.addBox(p[0], p[1], p[2], 3.8, 0.72, 0.72, crim, 1.55, 0.22, rotY, 0, side * 0.52);
    }
    let ap = tp(0, height * 0.98, 0);
    this.addBox(ap[0], ap[1], ap[2], span + 1.2, 0.85, 1.15, obs, 0.15, 0.26, rotY);
    this.addBox(ap[0], ap[1], ap[2], span * 0.9, 0.30, 1.26, gold, 1.8, 0.2, rotY);
    ap = tp(0, height + 1.45, 0);
    this.addOctahedron(ap[0], ap[1], ap[2], 0.85, 1.65, 0.85, gold, 2.0, 0.15);
  }

  build() {
    return {
      vertices: new Float32Array(this.verts),
      indices: new Uint32Array(this.indices),
      vertexCount: this.vertCount,
      indexCount: this.indices.length,
    };
  }
}
