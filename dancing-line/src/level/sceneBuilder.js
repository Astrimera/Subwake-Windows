// Handcrafted 5-Act Multi-Topology World & VALORANT "Die For You" Scene Builder
// Builds open obstacle plazas, terrain-camouflaged hidden paths, enclosed trenches, viaducts,
// floating sky-bridges, 24+ multi-part architectural/nature prefabs, molten lava river,
// cascading jade waterfalls, and Modeling Studio 3D guideline overlays.

import { MeshBuilder, MAT } from '../engine/geometry.js';
import { createRng, hexColor, shadeColor, lerpColor, fbm2D, clamp, TAU } from '../engine/math.js';
import { addFlatDeck, buildPrefab } from '../engine/prefabs.js';
import { DIRS } from './levelData.js';
import { BEAT_SEC, TURN_BEATS } from './musicScore.js';
import { getRoadZoneAtBeat, mergeCustomBlueprint } from './mapBlueprint.js';

const PALETTES = {
  split_neon:     { base: hexColor('#283042'), top: hexColor('#3e475e'), plazaTop: hexColor('#31394d'), plazaMat: MAT.NEON_GRID, plazaDash: hexColor('#f0e5d1'), camoTop: hexColor('#3a4256'), camoSide: hexColor('#2a3140'), camoMat: MAT.NEON_GRID, trim: hexColor('#ff9654'), em: 0.0, rough: 0.54, mat: MAT.NEON_GRID, topMat: MAT.NEON_GRID, trimEm: 0.65 },
  brimstone_noir: { base: hexColor('#6e4e40'), top: hexColor('#cf9f70'), plazaTop: hexColor('#cf9f70'), plazaMat: MAT.STONE,     camoTop: hexColor('#c49568'), camoSide: hexColor('#8a644a'), camoMat: MAT.STONE,     trim: hexColor('#e83546'), em: 0.0, rough: 0.74, mat: MAT.STONE,     topMat: MAT.STONE,     trimEm: 0.75 },
  phoenix_lava:   { base: hexColor('#2b1a28'), top: hexColor('#422938'), plazaTop: hexColor('#422938'), plazaMat: MAT.LAVA_ROCK, camoTop: hexColor('#321e2b'), camoSide: hexColor('#23141e'), camoMat: MAT.LAVA_ROCK, trim: hexColor('#ff882b'), em: 0.02, rough: 0.66, mat: MAT.LAVA_ROCK, topMat: MAT.LAVA_ROCK, trimEm: 0.95 },
  sage_jade:      { base: hexColor('#6d7362'), top: hexColor('#e8dfc8'), plazaTop: hexColor('#ebe2cc'), plazaMat: MAT.STONE,     plazaDash: hexColor('#d4c7ac'), camoTop: hexColor('#499452'), camoSide: hexColor('#387544'), camoMat: MAT.GRASS,     trim: hexColor('#c9392b'), em: 0.0, rough: 0.72, mat: MAT.STONE,     topMat: MAT.STONE,     trimEm: 0.15 },
  champions_sky:  { base: hexColor('#191a36'), top: hexColor('#dfd7c8'), plazaTop: hexColor('#181733'), plazaMat: MAT.MARBLE,    plazaDash: hexColor('#f5cd58'), plazaDashMat: MAT.BRASS, plazaDashEm: 0.34, camoTop: hexColor('#1e1c38'), camoSide: hexColor('#16162e'), camoMat: MAT.MARBLE, trim: hexColor('#f5c542'), em: 0.04, rough: 0.22, mat: MAT.MARBLE,    topMat: MAT.MARBLE,    trimEm: 0.90 },
  champions_gold: { base: hexColor('#241f42'), top: hexColor('#ebe2cc'), plazaTop: hexColor('#181733'), plazaMat: MAT.MARBLE,    plazaDash: hexColor('#ffd854'), plazaDashMat: MAT.BRASS, plazaDashEm: 0.42, camoTop: hexColor('#ebe2cc'), camoSide: hexColor('#282245'), camoMat: MAT.MARBLE, trim: hexColor('#ffd854'), em: 0.08, rough: 0.20, mat: MAT.MARBLE,    topMat: MAT.MARBLE,    trimEm: 1.10 },
};

export function buildWorldScene(renderer, levelData, customBlueprintJson = null) {
  const rng = createRng(20261205);
  const blueprint = mergeCustomBlueprint(customBlueprintJson);

  const actBuilders = [null, new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder()];
  const waterBuilders = [null, new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder()];
  const beamBuilders = [null, new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder(), new MeshBuilder()];

  const getActIdx = (beat) => (beat < 42 ? 1 : beat < 130 ? 2 : beat < 196 ? 3 : beat < 235 ? 4 : 5);
  const tryPlaceClear = (x, z, margin) => levelData.isClearOfPath(x, z, margin);

  const dynamicPlatforms = [];
  const animatedGears = [];
  const animatedWheels = [];
  const floatingCrystals = [];
  const orbitalSpheres = [];
  const astrolabeRings = [];
  const gateMeshes = [];

  // 1. BUILD ALL WALKABLE FLAT PLATFORMS (Honoring open_plaza / camouflaged / sunken_trench / viaduct / sky_bridge!)
  for (const p of levelData.platforms) {
    const actIdx = getActIdx(p.startBeat);
    const pal = PALETTES[p.style] || PALETTES.split_neon;
    if (p.rising || p.folding || p.crumbling || p.starlit) {
      const mb = new MeshBuilder();
      addFlatDeck(mb, p, pal, true);
      dynamicPlatforms.push({ platform: p, mesh: renderer.uploadMesh(mb.build()), actIdx });
    } else {
      addFlatDeck(actBuilders[actIdx], p, pal, false);
    }
  }

  // 2. BUILD ALL SOLID 3D MULTI-PART OBSTACLES
  for (const obs of levelData.obstacles) {
    const mb = actBuilders[obs.actIdx];
    buildPrefab(mb, obs.kind, obs.cx, obs.y, obs.cz, obs.rotY, obs.scale || 1.0, obs.opts || {}, rng);
  }

  // 3. BUILD DECLARATIVE LANDMARK & STUDIO BLUEPRINT PROPS (Default + User Custom!)
  for (const prop of blueprint.props) {
    const b = clamp(prop.beat ?? 0, 0, 307);
    const s = levelData.sampleAtBeat(b);
    const actIdx = getActIdx(b);
    const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
    const baseRot = s.dir === 0 ? 0 : Math.PI * 0.5;
    const wx = s.x + px * (prop.lat || 0);
    const wz = s.z + pz * (prop.lat || 0);
    const wy = s.y + (prop.dy || 0);
    buildPrefab(actBuilders[actIdx], prop.kind, wx, wy, wz, baseRot + (prop.rotRel || 0), prop.scale || 1.0, prop, rng);
  }

  // 4. BUILD 8 GLOWING JUMP PADS
  const jumpPadMeshes = [];
  for (const jp of levelData.jumpPads) {
    const mb = new MeshBuilder();
    const glowCol = jp.id >= 7 ? hexColor('#ffd854') : (jp.id === 4 || jp.id === 5) ? hexColor('#ff7b1c') : hexColor('#3ef2ff');
    mb.addBeveledBlock(0, 0.08, 0, 2.35, 0.2, 2.35, 0.06, hexColor('#1f2638'), 0.1, 0.28, null, MAT.BRASS);
    mb.addBox(0, 0.16, 0, 1.78, 0.14, 1.78, glowCol, 1.6, 0.15);
    mb.addBox(0.32, 0.26, -0.28, 0.72, 0.1, 0.2, [1, 1, 1], 1.9, 0.1,  Math.PI * 0.25);
    mb.addBox(0.32, 0.26,  0.28, 0.72, 0.1, 0.2, [1, 1, 1], 1.9, 0.1, -Math.PI * 0.25);
    mb.addBox(-0.24, 0.26, -0.28, 0.72, 0.1, 0.2, glowCol, 1.6, 0.1,  Math.PI * 0.25);
    mb.addBox(-0.24, 0.26,  0.28, 0.72, 0.1, 0.2, glowCol, 1.6, 0.1, -Math.PI * 0.25);
    jumpPadMeshes.push({
      jp, rotY: jp.dir === 0 ? 0 : Math.PI * 0.5,
      mesh: renderer.uploadMesh(mb.build()),
      actIdx: getActIdx(jp.startBeat),
    });
  }

  // 5. SHARED DYNAMIC PROP MESHES
  const sharedMeshes = {
    lineBox: (() => { const mb = new MeshBuilder(); mb.addBeveledBlock(0, 0, 0, 1, 1, 1, 0.06, [1, 1, 1], 0.22, 0.22, null, MAT.PIANO); return renderer.uploadMesh(mb.build()); })(),
    diamond: (() => { const mb = new MeshBuilder(); mb.addDiamondMesh(hexColor('#48ebff'), 1.25); return renderer.uploadMesh(mb.build()); })(),
    crown: (() => { const mb = new MeshBuilder(); mb.addCrownMesh(); return renderer.uploadMesh(mb.build()); })(),
    checkpointCrystal: (() => { const mb = new MeshBuilder(); mb.addCheckpointCrystalMesh(); return renderer.uploadMesh(mb.build()); })(),
    guideCorner: (() => { const mb = new MeshBuilder(); mb.addOctahedron(0, 0, 0, 0.36, 0.54, 0.36, hexColor('#ff5e3a'), 1.5, 0.15); return renderer.uploadMesh(mb.build()); })(),
    guideDot: (() => { const mb = new MeshBuilder(); mb.addOctahedron(0, 0, 0, 0.15, 0.15, 0.15, hexColor('#ffd866'), 1.35, 0.2); return renderer.uploadMesh(mb.build()); })(),
    gearLarge: (() => { const mb = new MeshBuilder(); mb.addClockworkGear(14, 5.2, 3.6, 0.85, hexColor('#402836'), hexColor('#ff7b24')); return renderer.uploadMesh(mb.build()); })(),
    gearMed: (() => { const mb = new MeshBuilder(); mb.addClockworkGear(10, 3.4, 2.2, 0.72, hexColor('#2d2236'), hexColor('#ff4d3d')); return renderer.uploadMesh(mb.build()); })(),
    waterwheel: (() => { const mb = new MeshBuilder(); mb.addWaterwheel(4.6, 1.5, hexColor('#2c6654'), hexColor('#38ffbf')); return renderer.uploadMesh(mb.build()); })(),
    orbitalSphere: (() => { const mb = new MeshBuilder(); mb.addOrbitalSphere(0, 0, 0, 5.6); return renderer.uploadMesh(mb.build()); })(),
    crystalSpire: (() => { const mb = new MeshBuilder(); mb.addCrystalCluster(0, 0, 0, 1.35, createRng(777), hexColor('#22d6a0'), hexColor('#9effdf')); return renderer.uploadMesh(mb.build()); })(),
    gateLeaf: (() => {
      const mb = new MeshBuilder();
      mb.addBeveledBlock(0, 2.5, 0, 1.8, 5.0, 0.5, 0.08, hexColor('#232938'), 0.08, 0.32, null, MAT.NEON_GRID);
      mb.addBox(0, 2.5, 0, 1.4, 4.2, 0.58, hexColor('#ff3650'), 1.1, 0.2);
      mb.addBox(0, 2.5, 0, 0.9, 3.4, 0.64, hexColor('#151a24'), 0.0, 0.4);
      mb.addOctahedron(0, 2.5, 0, 0.32, 0.68, 0.38, hexColor('#ffd854'), 1.6, 0.2);
      return renderer.uploadMesh(mb.build());
    })(),
  };

  const sliceSamples = (b0, b1) => levelData.pathSamples.filter((s) => s.beat >= b0 && s.beat <= b1);

  // =========================================================================
  // ACT I: 霓虹裂谷 · SPLIT RETAKE (Beats 0–42)
  // Wide Open Split Avenue Plaza (0–20) -> B-Heaven Viaduct (20–33) -> Cyber Sunken Trench (33–42)
  // =========================================================================
  {
    const mb1 = actBuilders[1];
    const bm1 = beamBuilders[1];

    mb1.addHeightfieldBand(
      sliceSamples(0, 43), levelData.pathSamples, 62, 3.2, 3.2,
      null,
      (wx, wy, wz, dist, smoothRelief, ny = 1) => {
        const slope = clamp((ny - 0.72) / 0.24, 0, 1);
        const flatRoadCol = hexColor('#384052');
        const cliffCol = hexColor('#545b70');
        const terraceTop = hexColor('#7a7d8c');
        return lerpColor(cliffCol, dist < 16 ? flatRoadCol : terraceTop, slope);
      },
      MAT.NEON_GRID, 0.64,
      (wx, wz, dist, sample, smoothRelief) => {
        const n = fbm2D(wx * 0.015, wz * 0.015, 3);
        const zone = getRoadZoneAtBeat(sample.beat);
        if (zone.mode === 'open_plaza') {
          const rim = clamp((dist - 16.0) / 10.0, 0, 1);
          const rimS = rim * rim * (3 - 2 * rim);
          return sample.y - 0.04 + rimS * (1.2 + n * 7.5);
        }
        if (zone.mode === 'sunken_trench') {
          const wall = clamp((dist - 4.4) / 6.5, 0, 1);
          const wallS = wall * wall * (3 - 2 * wall);
          return sample.y - 1.2 + wallS * (5.8 + n * 4.5);
        }
        return sample.y - 2.6 + n * 5.0 * smoothRelief;
      },
      true
    );

    // Rich Split Shophouses framing outer avenues (pushed back on camera-front side so foreground view stays wide open!)
    const accCols = [hexColor('#38f0ff'), hexColor('#ff3654'), hexColor('#38ff9c')];
    for (let b = 2; b <= 40; b += 3.2) {
      const s = levelData.sampleAtBeat(b);
      const zone = getRoadZoneAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const isCamFront = (s.dir === 0 && side === 1) || (s.dir === 1 && side === -1);
        const distOut = zone.mode === 'open_plaza'
          ? (isCamFront ? 15.5 + rng() * 5.0 : 11.8 + rng() * 5.5)
          : (isCamFront ? 13.5 + rng() * 5.0 : 9.8 + rng() * 5.5);
        const bx = s.x + px * side * distOut;
        const bz = s.z + pz * side * distOut;
        if (tryPlaceClear(bx, bz, 5.2)) {
          const rotY = (s.dir === 0 ? 0 : Math.PI * 0.5) + (side > 0 ? Math.PI : 0);
          buildPrefab(mb1, 'split_shophouse', bx, s.y - (zone.mode === 'viaduct' ? 3.5 : 0.05), bz, rotY, (isCamFront ? 0.85 : 1.0) + rng() * 0.2, { accent: accCols[Math.floor(b) % 3], extraH: isCamFront ? 0 : rng() * 4 }, rng);
        }
      }
    }

    // Warm dusk sidewalk sakura planters & brass streetlamps lining Act I's wide Split Boulevard!
    for (let b = 2.5; b <= 19.5; b += 3.2) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const isCamFront = (s.dir === 0 && side === 1) || (s.dir === 1 && side === -1);
        const sx = s.x + px * side * (isCamFront ? 10.2 : 7.2);
        const sz = s.z + pz * side * (isCamFront ? 10.2 : 7.2);
        if (tryPlaceClear(sx, sz, 2.4)) {
          buildPrefab(mb1, 'sakura_planter', sx, s.y - 0.03, sz, s.dir === 0 ? 0 : Math.PI * 0.5, isCamFront ? 0.85 : 1.0, {}, rng);
        }
      }
    }

    // Track-side glowing cyber streetlamp pylons ONLY along viaduct/trench edges (not open_plaza!)
    for (let b = 21; b <= 40; b += 3.0) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const lx = s.x + px * side * (s.width * 0.5 + 3.2);
        const lz = s.z + pz * side * (s.width * 0.5 + 3.2);
        if (tryPlaceClear(lx, lz, 1.1)) {
          mb1.addCylinder(lx, s.y + 1.8, lz, 0.16, 0.12, 3.8, 6, hexColor('#273142'), 0, 0.4, 0, 0, 0, MAT.NEON_GRID);
          mb1.addOctahedron(lx, s.y + 4.0, lz, 0.25, 0.42, 0.25, accCols[Math.floor(b) % 3], 1.75, 0.15);
        }
      }
    }

    // Pulsing B-Site VALORANT Spike + Sniper Laser Beams near B-Heaven Terrace (Beat 24–27)
    const spPos = levelData.sampleAtBeat(25.0);
    mb1.addSpikeDevice(spPos.x + 4.2, spPos.y, spPos.z + 4.2, 1.3);
    for (const lb of [24.0, 25.5, 27.0]) {
      const ls = levelData.sampleAtBeat(lb);
      bm1.addGodRayShaft(ls.x + 7.5, ls.y + 8.0, ls.z - 7.5, 0.35, 16.0, 0.72, -0.72, 0, hexColor('#ff2945'), 0.45);
    }
    const archB = levelData.sampleAtBeat(28.0);
    mb1.addGothicLightArch(archB.x, archB.y, archB.z, 7.6, 9.2, archB.dir === 0 ? Math.PI * 0.5 : 0, hexColor('#1f283b'), hexColor('#52678a'), hexColor('#3ef2ff'));
  }

  // =========================================================================
  // ACT II: 硝烟迷城 · BRIMSTONE'S FOG (Beats 42–130)
  // Camouflaged Hidden Ash Ruins (42–74.5) -> Orbital Viaduct (74.5–110) -> Fortress Trench (110–130)
  // =========================================================================
  {
    const mb2 = actBuilders[2];
    const bm2 = beamBuilders[2];

    mb2.addHeightfieldBand(
      sliceSamples(41, 131), levelData.pathSamples, 72, 4.2, 4.0,
      null,
      (wx, wy, wz, dist, smoothRelief, ny = 1) => {
        // Warm sun-baked Mediterranean ochre sandstone plateau transitioning into rust-terracotta cliff strata!
        const slope = clamp((ny - 0.70) / 0.24, 0, 1);
        const cliff = hexColor('#7d5446');
        const plateau = lerpColor(hexColor('#c49568'), hexColor('#d6ad7e'), clamp((wy - 1) / 14, 0, 1));
        return lerpColor(cliff, plateau, slope);
      },
      MAT.STONE, 0.76,
      (wx, wz, dist, sample, smoothRelief) => {
        const n = fbm2D(wx * 0.014 + 12.4, wz * 0.014 - 8.1, 3);
        const zone = getRoadZoneAtBeat(sample.beat);
        if (zone.mode === 'camouflaged') {
          const rim = clamp((dist - 16.5) / 11.0, 0, 1);
          const rimS = rim * rim * (3 - 2 * rim);
          return sample.y - 0.032 + rimS * (1.5 + n * 10.5);
        }
        if (zone.mode === 'sunken_trench') {
          const wall = clamp((dist - 4.4) / 7.5, 0, 1);
          const wallS = wall * wall * (3 - 2 * wall);
          return sample.y - 1.2 + wallS * (5.4 + n * 6.5);
        }
        return sample.y - 2.6 + n * 8.5 * smoothRelief + clamp((dist - 16) * 0.16, 0, 6.0);
      },
      true
    );

    // Brimstone's Orbital Sphere + Crimson Laser hovering beside Jump #3 (Beat 74.5 -> 76)
    const jp3 = levelData.jumpPads[2];
    const orbX = (jp3.x + jp3.landX) * 0.5 + 14.0;
    const orbZ = (jp3.z + jp3.landZ) * 0.5 - 14.0;
    orbitalSpheres.push({ x: orbX, y: jp3.y + 16.5, z: orbZ, actIdx: 2 });
    bm2.addGodRayShaft(orbX, jp3.y + 16.0, orbZ, 3.8, 32.0, 0, 0, 0, hexColor('#ff2442'), 0.42);
    for (let b = 48; b <= 124; b += 14) {
      const s = levelData.sampleAtBeat(b);
      bm2.addGodRayShaft(s.x - 6, s.y + 14.0, s.z + 6, 4.8, 20.0, 0.32, 0.25, 0, hexColor('#c9d2e0'), 0.14);
    }

    // Outer Sun-Baked Sandstone Cliffs, Ruined Colonnades, Terracotta Fortress Walls & Mediterranean Cypresses!
    for (let b = 44; b <= 128; b += 3.8) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const isCamFront = (s.dir === 0 && side === 1) || (s.dir === 1 && side === -1);
        const mx = s.x + px * side * ((isCamFront ? 13.5 : 9.8) + rng() * 13.0);
        const mz = s.z + pz * side * ((isCamFront ? 13.5 : 9.8) + rng() * 13.0);
        if (tryPlaceClear(mx, mz, 4.2)) {
          const r = rng();
          if (r < 0.26) {
            buildPrefab(mb2, 'strata_cliff', mx, s.y - 0.5, mz, rng() * TAU, 0.95 + rng() * 0.55, {}, rng);
          } else if (r < 0.54) {
            buildPrefab(mb2, 'ruined_colonnade', mx, s.y - 0.03, mz, rng() * TAU, 1.0 + rng() * 0.3, { extraH: rng() * 2.2 }, rng);
          } else if (r < 0.76) {
            buildPrefab(mb2, 'broken_fortress_wall', mx, s.y - 0.03, mz, s.dir === 0 ? 0 : Math.PI * 0.5, 1.05 + rng() * 0.3, {}, rng);
          } else {
            buildPrefab(mb2, 'cypress_tree', mx, s.y - 0.03, mz, rng() * TAU, 1.0 + rng() * 0.45, {}, rng);
          }
        }
      }
    }
  }

  // =========================================================================
  // ACT III: 烈焰迷宫 · PHOENIX'S LABYRINTH (Beats 130–196)
  // Basalt Canyon Viaduct (130–144) -> Camouflaged Sunken Magma Shelf (144–160) -> Fire Wall Viaduct (160–196)
  // =========================================================================
  {
    const mb3 = actBuilders[3];
    const wb3 = waterBuilders[3];
    const bm3 = beamBuilders[3];

    mb3.addHeightfieldBand(
      sliceSamples(129, 197), levelData.pathSamples, 60, 4.0, 3.8,
      null,
      (wx, wy, wz, dist, smoothRelief, ny = 1) => {
        const slope = clamp((ny - 0.65) / 0.28, 0, 1);
        return lerpColor(hexColor('#5c2a30'), hexColor('#321f29'), slope);
      },
      MAT.LAVA_ROCK, 0.68,
      (wx, wz, dist, sample, smoothRelief) => {
        const n = fbm2D(wx * 0.015 - 5.2, wz * 0.015 + 9.7, 3);
        const zone = getRoadZoneAtBeat(sample.beat);
        if (zone.mode === 'camouflaged') {
          const edge = clamp((dist - 14.0) / 6.5, 0, 1);
          const edgeS = edge * edge * (3 - 2 * edge);
          const farWall = clamp((dist - 24.0) / 10.0, 0, 1);
          return (sample.y - 0.032) * (1 - edgeS) + (-5.6 + farWall * 12.0 * n) * edgeS;
        }
        const wallRise = n * 15.0 + clamp((dist - 15) * 0.25, 0, 9.0);
        const gorgeT = clamp((dist - 15.0) / 11.0, 0, 1);
        const gorgeSmooth = gorgeT * gorgeT * (3 - 2 * gorgeT);
        const canyonBed = -6.0 + wallRise * gorgeSmooth;
        const ridgeBed = sample.y - 2.2 + (-3.0 + wallRise) * smoothRelief;
        return gorgeT < 1.0 ? Math.min(ridgeBed, canyonBed) : canyonBed;
      },
      true
    );

    const s3a = levelData.sampleAtBeat(132), s3b = levelData.sampleAtBeat(195);
    const lcx = (s3a.x + s3b.x) * 0.5, lcz = (s3a.z + s3b.z) * 0.5;
    wb3.addQuad([lcx - 320, -3.9, lcz + 320], [lcx + 320, -3.9, lcz + 320], [lcx + 320, -3.9, lcz - 320], [lcx - 320, -3.9, lcz - 320], hexColor('#ff4d0a'), 0, 0.0);

    // Fire Wall Arch framing Jump #4 (Beat 160 -> 161.75)
    const jp4 = levelData.jumpPads[3];
    const mid4X = (jp4.x + jp4.landX) * 0.5, mid4Z = (jp4.z + jp4.landZ) * 0.5;
    mb3.addFireWallArch(mid4X, jp4.y + 0.5, mid4Z, 8.8, 10.6, jp4.dir === 0 ? Math.PI * 0.5 : 0);
    bm3.addGodRayShaft(mid4X, jp4.y + 14.0, mid4Z, 5.2, 18.0, 0.25, 0.2, 0, hexColor('#ff801f'), 0.32);

    // Subtle flush lava vents scattered on the Sunken Magma Shelf
    for (let b = 146; b <= 159; b += 2.0) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      const side = Math.floor(b) % 2 === 0 ? 1 : -1;
      const vx = s.x + px * side * (4.5 + rng() * 5.0), vz = s.z + pz * side * (4.5 + rng() * 5.0);
      if (tryPlaceClear(vx, vz, 2.8)) {
        buildPrefab(mb3, 'lava_vent', vx, s.y - 0.03, vz, rng() * TAU, 0.9 + rng() * 0.5, {}, rng);
      }
    }

    // Spinning Fiery Clockwork Gears & Basalt Columns / Obsidian Obelisks
    for (let b = 131; b <= 194; b += 3.6) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      const side = Math.floor(b) % 2 === 0 ? 1 : -1;
      const gx = s.x + px * side * 8.4, gz = s.z + pz * side * 8.4;
      if (tryPlaceClear(gx, gz, 4.0) && getRoadZoneAtBeat(b).mode !== 'camouflaged') {
        animatedGears.push({ x: gx, y: s.y + 1.5, z: gz, rotY: s.dir === 0 ? 0 : Math.PI * 0.5, speed: side * 0.72, large: rng() < 0.55, actIdx: 3 });
      }
      for (const sd of [-1, 1]) {
        const rx = s.x + px * sd * (11.5 + rng() * 10.0), rz = s.z + pz * sd * (11.5 + rng() * 10.0);
        if (tryPlaceClear(rx, rz, 4.0)) {
          buildPrefab(mb3, rng() < 0.65 ? 'basalt_columns' : 'obsidian_obelisk', rx, s.y - 1.5, rz, rng() * TAU, 1.15 + rng() * 0.5, {}, rng);
        }
      }
    }
  }

  // =========================================================================
  // ACT IV: 翡翠圣林 · SAGE'S SANCTUARY (Beats 196–235)
  // Open Courtyard Plaza (196–210) -> Camouflaged Hidden Meadow (210–224) -> Sanctuary Viaduct (224–235)
  // =========================================================================
  {
    const mb4 = actBuilders[4];
    const wb4 = waterBuilders[4];
    const bm4 = beamBuilders[4];

    mb4.addHeightfieldBand(
      sliceSamples(195, 236), levelData.pathSamples, 64, 3.2, 3.2,
      null,
      (wx, wy, wz, dist, smoothRelief, ny = 1) => {
        // Sunlit warm olive-emerald meadow on gentle tops, warm sandstone cliff rock on steeper slopes!
        const slope = clamp((ny - 0.74) / 0.20, 0, 1);
        const cliffRock = hexColor('#9c8a72');
        const grass = lerpColor(hexColor('#499452'), hexColor('#74b556'), clamp((wy - 2) / 11, 0, 1));
        return lerpColor(cliffRock, grass, slope);
      },
      MAT.GRASS, 0.76,
      (wx, wz, dist, sample, smoothRelief) => {
        const n = fbm2D(wx * 0.013 + 22.1, wz * 0.013 + 4.3, 3);
        const zone = getRoadZoneAtBeat(sample.beat);
        if (sample.beat >= 208.5 && sample.beat <= 211.5 && dist > 6.5 && dist < 24) {
          const riverT = clamp((dist - 12) / 10, 0, 1);
          const dropBed = -1.6 + (n * 9.0) * (riverT * riverT);
          return Math.min(sample.y - 0.04, dropBed);
        }
        if (zone.mode === 'open_plaza' || zone.mode === 'camouflaged') {
          const rim = clamp((dist - 16.0) / 11.5, 0, 1);
          const rimS = rim * rim * (3 - 2 * rim);
          return sample.y - 0.032 + rimS * (1.2 + n * 10.5);
        }
        return sample.y - 2.2 + n * 8.5 * smoothRelief + clamp((dist - 14) * 0.14, 0, 6.0);
      },
      true
    );

    // Sparkling Turquoise Jade Valley Pool & Waterfall beside Drop-Down #5 (Beat 210, Y = 5.5 -> 3.0)
    const ds = levelData.sampleAtBeat(210);
    wb4.addQuad([ds.x - 42, 0.8, ds.z + 42], [ds.x + 42, 0.8, ds.z + 42], [ds.x + 42, 0.8, ds.z - 42], [ds.x - 42, 0.8, ds.z - 42], hexColor('#24b8bd'), 0, 0.0);
    const dpx = ds.dir === 0 ? 0 : 1, dpz = ds.dir === 0 ? 1 : 0;
    for (const side of [-1, 1]) {
      const wx = ds.x + dpx * side * 9.5, wz = ds.z + dpz * side * 9.5;
      buildPrefab(mb4, 'strata_cliff', wx + dpx * side * 3.8, 0.5, wz + dpz * side * 3.8, 0.4, 1.35, { colBot: hexColor('#7a6c5a'), colMid: hexColor('#9c8b74'), colTop: hexColor('#5ca65c') }, rng);
      wb4.addQuad([wx - 2.6, 0.6, wz], [wx + 2.6, 0.6, wz], [wx + 2.6, ds.y + 3.0, wz], [wx - 2.6, ds.y + 3.0, wz], hexColor('#7cf5f0'), 0, 1.0);
      animatedWheels.push({ x: wx - dpx * side * 1.2, y: ds.y - 2.5, z: wz - dpz * side * 1.2, rotY: ds.dir === 0 ? 0 : Math.PI * 0.5, speed: side * 1.1, actIdx: 4 });
    }

    // Lush Outer Weeping Blossom Trees, Bamboo Groves & Jade Crystals (keep foreground open for crisp camera!)
    for (let b = 197; b <= 233; b += 2.2) {
      const s = levelData.sampleAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const isCamFront = (s.dir === 0 && side === 1) || (s.dir === 1 && side === -1);
        const tx = s.x + px * side * ((isCamFront ? 13.0 : 9.8) + rng() * 9.0);
        const tz = s.z + pz * side * ((isCamFront ? 13.0 : 9.8) + rng() * 9.0);
        if (tryPlaceClear(tx, tz, 3.4)) {
          const r = rng();
          if (r < 0.42) {
            buildPrefab(mb4, 'weeping_blossom_tree', tx, s.y - 0.05, tz, rng() * TAU, 0.95 + rng() * 0.45, {}, rng);
          } else if (r < 0.72) {
            buildPrefab(mb4, 'bamboo_grove', tx, s.y - 0.05, tz, rng() * TAU, 0.95 + rng() * 0.4, {}, rng);
          } else if (r < 0.9) {
            mb4.addCrystalCluster(tx, s.y - 0.05, tz, 1.05 + rng() * 0.6, rng, hexColor('#1fb890'), hexColor('#7affda'));
          } else {
            buildPrefab(mb4, 'stone_lantern', tx, s.y - 0.05, tz, 0, 1.0, {}, rng);
          }
        }
      }
      if (Math.floor(b) % 10 === 0) {
        bm4.addGodRayShaft(s.x, s.y + 12.0, s.z, 4.2, 15.0, 0.35, 0.28, s.dir === 0 ? Math.PI * 0.5 : 0, hexColor('#ffe8a8'), 0.18);
      }
    }

    // Iconic 3-Tiered Kyoto Shrine Pagodas & Sakura Groves planted cleanly into Act IV's rolling emerald hillsides!
    for (const pb of [203.5, 217.5, 228.5]) {
      const ps = levelData.sampleAtBeat(pb);
      const px = ps.dir === 0 ? 0 : 1, pz = ps.dir === 0 ? 1 : 0;
      const farSide = ps.dir === 0 ? -1 : 1; // camera-far hilltop side!
      const distOut = 25.0;
      const gx = ps.x + px * farSide * distOut;
      const gz = ps.z + pz * farSide * distOut;
      if (tryPlaceClear(gx, gz, 8.0)) {
        const evalHillY = (wx, wz) => {
          const n = fbm2D(wx * 0.013 + 22.1, wz * 0.013 + 4.3, 3);
          const rim = clamp((distOut - 16.0) / 11.5, 0, 1);
          const rimS = rim * rim * (3 - 2 * rim);
          return ps.y - 0.04 + rimS * (1.2 + n * 10.5);
        };
        buildPrefab(mb4, 'shrine_pagoda', gx, evalHillY(gx, gz) - 0.45, gz, 0.3, 1.32, {}, rng);
        buildPrefab(mb4, 'weeping_blossom_tree', gx + 4.8, evalHillY(gx + 4.8, gz - 3.2) - 0.25, gz - 3.2, 1.2, 1.22, {}, rng);
        buildPrefab(mb4, 'weeping_blossom_tree', gx - 4.5, evalHillY(gx - 4.5, gz + 3.5) - 0.25, gz + 3.5, 2.5, 1.15, {}, rng);
      }
    }
  }

  // =========================================================================
  // ACT V: 冠军破晓 · CHAMPIONS FRACTURE (Beats 235–308)
  // Starlit Sky-Bridge (235–260) -> Obsidian Mirror Plaza (260–284) -> Summit Citadel (284–308)
  // =========================================================================
  {
    const mb5 = actBuilders[5];
    const wb5 = waterBuilders[5];
    const bm5 = beamBuilders[5];

    // Expansive Ceremonial Obsidian-Indigo Royal Marble Plaza Apron for Beats 260–284 (open_plaza at Y = +8.5)
    mb5.addHeightfieldBand(
      sliceSamples(259, 285), levelData.pathSamples, 34, 3.6, 3.6,
      null,
      (wx, wy, wz, dist, smoothRelief, ny = 1) => {
        const slope = clamp((ny - 0.72) / 0.22, 0, 1);
        return lerpColor(hexColor('#15142e'), hexColor('#222042'), slope);
      },
      MAT.MARBLE, 0.24,
      (wx, wz, dist, sample) => {
        const edge = clamp((dist - 15.0) / 4.5, 0, 1);
        const edgeS = edge * edge * (3 - 2 * edge);
        return (sample.y - 0.04) * (1 - edgeS) + (sample.y - 6.5) * edgeS;
      },
      true
    );

    const s5a = levelData.sampleAtBeat(235), s5b = levelData.sampleAtBeat(308);
    const scx = (s5a.x + s5b.x) * 0.5, scz = (s5a.z + s5b.z) * 0.5;
    wb5.addQuad([scx - 420, 1.5, scz + 420], [scx + 420, 1.5, scz + 420], [scx + 420, 1.5, scz - 420], [scx - 420, 1.5, scz - 420], hexColor('#0b102b'), 0, 0.0);

    for (let b = 236; b <= 300; b += 2.6) {
      const s = levelData.sampleAtBeat(b);
      const zone = getRoadZoneAtBeat(b);
      const px = s.dir === 0 ? 0 : 1, pz = s.dir === 0 ? 1 : 0;
      for (const side of [-1, 1]) {
        const cx = s.x + px * side * (zone.mode === 'open_plaza' ? (10.5 + rng() * 6.0) : (9.5 + rng() * 14.0));
        const cz = s.z + pz * side * (zone.mode === 'open_plaza' ? (10.5 + rng() * 6.0) : (9.5 + rng() * 14.0));
        if (tryPlaceClear(cx, cz, 4.0)) {
          const roll = rng();
          if (zone.mode === 'open_plaza') {
            buildPrefab(mb5, roll < 0.5 ? 'trophy_spire' : 'champions_v_wing', cx, s.y - 0.04, cz, s.dir === 0 ? 0 : Math.PI * 0.5, 1.0 + rng() * 0.25, {}, rng);
          } else if (roll < 0.42) {
            buildPrefab(mb5, 'floating_sky_island', cx, s.y - 2.5 + (rng() - 0.5) * 2.5, cz, rng() * TAU, 0.85 + rng() * 0.35, {}, rng);
          } else if (roll < 0.72) {
            mb5.addSplitSkyscraper(cx, s.y - 10.0, cz, 4.2 + rng() * 1.8, 4.2 + rng() * 1.8, 12 + rng() * 8, (rng() - 0.5) * 0.5, rng() < 0.5 ? hexColor('#ff385c') : hexColor('#ffd854'));
          } else {
            floatingCrystals.push({ x: cx, baseY: s.y - 1.5 + rng() * 4.5, z: cz, scale: 1.05 + rng() * 0.8, phase: rng() * TAU, bobAmp: 0.55 + rng() * 0.65, rotSpeed: (rng() - 0.5) * 0.65, actIdx: 5 });
          }
        }
      }
      if (Math.floor(b) % 10 === 0) {
        const rotY = s.dir === 0 ? Math.PI * 0.5 : 0;
        mb5.addGothicLightArch(s.x, s.y, s.z, 8.0, 10.2, rotY, hexColor('#171830'), hexColor('#ffe07a'), b >= 280 ? hexColor('#ffd854') : hexColor('#ff385c'));
        bm5.addGodRayShaft(s.x, s.y + 16.0, s.z, 3.6, 16.5, 0.15, 0.15, rotY, b >= 280 ? hexColor('#ffe07a') : hexColor('#ff4d6d'), 0.18);
      }
    }

    // GRAND CHAMPIONS SUMMIT TROPHY DAIS & COLOSSAL ASTROLABE PORTAL (Beat 304, Y = +13.5)
    const fin = levelData.finish;
    const fRotY = fin.dir === 0 ? Math.PI * 0.5 : 0;
    mb5.addCylinder(fin.x, fin.y - 1.5, fin.z, 12.5, 11.4, 2.4, 16, hexColor('#1b1d38'), 0.1, 0.28, 0, 0, 0, MAT.MARBLE);
    mb5.addCylinder(fin.x, fin.y - 0.3, fin.z, 10.0, 9.6, 0.45, 16, hexColor('#ffd854'), 0.5, 0.2, 0, 0, 0, MAT.BRASS);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU + Math.PI / 8;
      const ox = fin.x + Math.cos(a) * 10.4, oz = fin.z + Math.sin(a) * 10.4;
      if (tryPlaceClear(ox, oz, 1.2)) {
        mb5.addCylinder(ox, fin.y + 3.4, oz, 0.5, 0.3, 6.8, 6, hexColor('#191c36'), 0.15, 0.28, 0, 0, 0, MAT.MARBLE);
        mb5.addOctahedron(ox, fin.y + 7.5, oz, 0.48, 1.1, 0.48, i % 2 === 0 ? hexColor('#ffd854') : hexColor('#ff385c'), 1.9, 0.15);
      }
    }
    mb5.addChampionsPortal(fin.x, fin.y, fin.z, 9.6, 13.6, fRotY);
    bm5.addGodRayShaft(fin.x, fin.y + 26.0, fin.z, 6.6, 26.5, 0, 0, fRotY, hexColor('#ffe082'), 0.26);

    for (const rc of [
      { r: 9.2, tube: 0.26, speedX: 0.25, speedY: 0.48, speedZ: 0.15, col: hexColor('#ffd854'), glow: hexColor('#fff3b0') },
      { r: 7.2, tube: 0.22, speedX: -0.42, speedY: 0.32, speedZ: 0.35, col: hexColor('#ff385c'), glow: hexColor('#ff9eb0') },
      { r: 11.2, tube: 0.28, speedX: 0.15, speedY: -0.28, speedZ: -0.22, col: hexColor('#52f2ff'), glow: hexColor('#c2fbff') },
    ]) {
      const rmb = new MeshBuilder();
      rmb.addAstrolabeRing(rc.r, rc.tube, rc.col, rc.glow);
      astrolabeRings.push({ x: fin.x, y: fin.y + 6.8, z: fin.z, speedX: rc.speedX, speedY: rc.speedY, speedZ: rc.speedZ, mesh: renderer.uploadMesh(rmb.build()), actIdx: 5 });
    }
  }

  // Dynamic Opening Gates — bespoke architectural portals per Act (ZERO clunky generic pyramids!)
  for (const g of levelData.gates) {
    const actIdx = getActIdx(g.beat);
    const rotY = g.dir === 0 ? Math.PI * 0.5 : 0;
    if (actIdx === 1) {
      buildPrefab(actBuilders[actIdx], 'highway_gantry', g.x, g.y, g.z, rotY, 1.0, { span: g.width + 2.6, height: 6.4 }, rng);
    } else if (actIdx === 2) {
      actBuilders[actIdx].addGothicDoorFrame(g.x, g.y, g.z, g.width + 1.4, rotY, hexColor('#cfa374'), hexColor('#b84937'), hexColor('#f2c054'));
    } else if (actIdx === 3) {
      buildPrefab(actBuilders[actIdx], 'hanging_brazier_arch', g.x, g.y, g.z, rotY, 1.0, { span: g.width + 2.4, height: 7.4 }, rng);
    } else if (actIdx === 4) {
      buildPrefab(actBuilders[actIdx], 'jade_torii_arch', g.x, g.y, g.z, rotY, 1.0, { span: g.width + 2.6, height: 7.4 }, rng);
    } else {
      actBuilders[actIdx].addGothicLightArch(g.x, g.y, g.z, g.width + 2.4, 8.8, rotY, hexColor('#1d1e38'), hexColor('#e6dfd2'), hexColor('#f5c542'));
    }
    gateMeshes.push({ gate: g, rotY, actIdx });
  }

  // Upload all 5 Acts' Static, Water & Volumetric God Ray meshes
  const staticActMeshes = [null], waterActMeshes = [null], beamActMeshes = [null];
  for (let a = 1; a <= 5; a++) {
    staticActMeshes.push(actBuilders[a].indices.length > 0 ? renderer.uploadMesh(actBuilders[a].build()) : null);
    waterActMeshes.push(waterBuilders[a].indices.length > 0 ? renderer.uploadMesh(waterBuilders[a].build()) : null);
    beamActMeshes.push(beamBuilders[a].indices.length > 0 ? renderer.uploadMesh(beamBuilders[a].build()) : null);
  }

  // Beat Guideline Markers floating above walkable path
  const guideMarkers = [];
  for (let i = 0; i < levelData.turnTimes.length; i++) {
    const beat = levelData.turnTimes[i] / BEAT_SEC;
    const s = levelData.sampleAtBeat(beat);
    guideMarkers.push({ kind: 'corner', beat, time: levelData.turnTimes[i], x: s.x, y: s.y + 0.68, z: s.z });
  }
  for (let b = 2; b < 304; b += 1.0) {
    const s = levelData.sampleAtBeat(b);
    if (s.kind === 'walk') guideMarkers.push({ kind: 'dot', beat: b, time: b * BEAT_SEC, x: s.x, y: s.y + 0.42, z: s.z });
  }

  return {
    staticActMeshes,
    waterActMeshes,
    beamActMeshes,
    dynamicPlatforms,
    jumpPadMeshes,
    sharedMeshes,
    animatedGears,
    animatedWheels,
    floatingCrystals,
    orbitalSpheres,
    astrolabeRings,
    gateMeshes,
    guideMarkers,
  };
}

// 3D Guideline Spine, Turn Diamond Beacons & Corridor Safety Rails for the Live 3D Modeling Studio
export function buildGuidelineOverlayMesh(renderer, levelData) {
  const mb = new MeshBuilder();
  const spineCol = hexColor('#ffd854');
  const railCol = hexColor('#3ef2ff');
  const jumpCol = hexColor('#ff5e3a');

  for (let i = 0; i < levelData.segments.length; i++) {
    const seg = levelData.segments[i];
    if (seg.kind === 'walk') {
      const cx = (seg.x0 + seg.x1) * 0.5;
      const cz = (seg.z0 + seg.z1) * 0.5;
      const len = seg.dir === 0 ? Math.abs(seg.x1 - seg.x0) : Math.abs(seg.z1 - seg.z0);
      const sx = seg.dir === 0 ? Math.max(0.2, len) : 0.28;
      const sz = seg.dir === 1 ? Math.max(0.2, len) : 0.28;
      // Central golden beat spine hovering at +0.26u
      mb.addBox(cx, seg.y0 + 0.26, cz, sx, 0.14, sz, spineCol, 1.8, 0.15);
      // Left & right corridor clearance safety boundary strips (width * 0.5 + 0.55)
      const safeHalf = seg.width * 0.5 + 0.55;
      const px = seg.dir === 0 ? 0 : 1, pz = seg.dir === 0 ? 1 : 0;
      for (const sd of [-1, 1]) {
        mb.addBox(
          cx + px * sd * safeHalf, seg.y0 + 0.12, cz + pz * sd * safeHalf,
          seg.dir === 0 ? Math.max(0.2, len) : 0.08, 0.08, seg.dir === 1 ? Math.max(0.2, len) : 0.08,
          railCol, 1.4, 0.2
        );
      }
    } else {
      // Sample parabolic jump or drop trajectory cleanly as glowing guide beads
      const steps = 6;
      for (let k = 0; k <= steps; k++) {
        const b = seg.startBeat + (seg.endBeat - seg.startBeat) * (k / steps);
        const s = levelData.sampleAtBeat(b);
        mb.addOctahedron(s.x, s.y + 0.35, s.z, 0.24, 0.24, 0.24, jumpCol, 1.9, 0.15);
      }
    }
  }

  for (const tb of TURN_BEATS) {
    const s = levelData.sampleAtBeat(tb);
    mb.addOctahedron(s.x, s.y + 0.95, s.z, 0.38, 0.62, 0.38, hexColor('#ff3654'), 1.95, 0.15);
  }

  return renderer.uploadMesh(mb.build());
}
